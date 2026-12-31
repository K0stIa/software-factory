package dispatcher

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestHostProcessForbidden(t *testing.T) {
	t.Setenv("SF_ALLOW_HOST_PROCESS", "")
	d := NewHostProcessForbiddenDispatcher()
	_, err := d.Dispatch(context.Background(), DispatchRequest{
		Name:     "001-test",
		Runtime:  "process",
		Provider: "claude",
		TaskKey:  "execute",
	})
	if !errors.Is(err, ErrHostProcessForbidden) {
		t.Fatalf("expected ErrHostProcessForbidden, got %v", err)
	}
}

func TestPodmanDispatcherReadOnlyLeadAndBudgetFlag(t *testing.T) {
	d := NewPodmanDispatcher(PodmanDispatcherConfig{
		FactoryDir: "/factory",
		Image:      "localhost/sf-agent:local",
		Network:    "sf",
	})
	leadArgs := d.BuildPodmanArgs("lead-1", DispatchRequest{
		Name:         "lead-1",
		Provider:     "claude",
		Model:        "claude-haiku-5-5",
		TaskKey:      "schedule",
		WorktreePath: "/tmp/repo",
	}, 0.50, nil, "sys", "plan this")
	joined := strings.Join(leadArgs, " ")
	if !strings.Contains(joined, "/tmp/repo:/work:ro,Z") {
		t.Fatalf("expected read-only mount for schedule role, got: %s", joined)
	}
	if !strings.Contains(joined, "--max-budget-usd 0.50") {
		t.Fatalf("expected --max-budget-usd 0.50, got: %s", joined)
	}
	if strings.Contains(joined, "--dangerously-skip-permissions") {
		t.Fatalf("lead role must not receive --dangerously-skip-permissions: %s", joined)
	}

	workerArgs := d.BuildPodmanArgs("worker-1", DispatchRequest{
		Name:         "worker-1",
		Provider:     "claude",
		Model:        "claude-haiku-5-5",
		TaskKey:      "execute",
		WorktreePath: "/tmp/wt-1",
	}, 1.25, nil, "sys", "build feature")
	wJoined := strings.Join(workerArgs, " ")
	if !strings.Contains(wJoined, "/tmp/wt-1:/work:Z") {
		t.Fatalf("expected writable worktree mount for execute role, got: %s", wJoined)
	}
	if !strings.Contains(wJoined, "--max-budget-usd 1.25") {
		t.Fatalf("expected --max-budget-usd 1.25, got: %s", wJoined)
	}
}

func TestPodmanDispatcherBudgetExceededRefusesSpawn(t *testing.T) {
	factoryDir, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	tmp := t.TempDir()
	ledger := filepath.Join(tmp, "ledger.jsonl")
	if err := os.WriteFile(ledger, []byte(`{"estUsd":100.0,"cli":"claude","model":"test"}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	spawned := false
	d := NewPodmanDispatcher(PodmanDispatcherConfig{
		ProjectDir:             tmp,
		RuntimeDir:             filepath.Join(tmp, ".noodle"),
		FactoryDir:             factoryDir,
		LedgerPath:             ledger,
		BudgetUSD:              100.0,
		DefaultTicketBudgetUSD: 0.50,
		CommandRunner: func(ctx context.Context, name string, args ...string) *exec.Cmd {
			spawned = true
			return exec.CommandContext(ctx, "true")
		},
	})
	_, err = d.Dispatch(context.Background(), DispatchRequest{
		Name:         "001-over-budget",
		Prompt:       "hello",
		Provider:     "claude",
		Model:        "claude-haiku-5-5",
		WorktreePath: tmp,
		Runtime:      "podman",
		TaskKey:      "execute",
		BudgetCap:    0.50,
	})
	if !errors.Is(err, ErrBudgetExceeded) {
		t.Fatalf("expected ErrBudgetExceeded, got %v", err)
	}
	if spawned {
		t.Fatalf("podman container must NOT spawn when budget is exceeded")
	}
}

func TestPodmanDispatcherRecordsCostAndReleasesReservation(t *testing.T) {
	factoryDir, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	tmp := t.TempDir()
	ledger := filepath.Join(tmp, "ledger.jsonl")
	d := NewPodmanDispatcher(PodmanDispatcherConfig{
		ProjectDir: tmp,
		RuntimeDir: filepath.Join(tmp, ".noodle"),
		FactoryDir: factoryDir,
		LedgerPath: ledger,
		CommandRunner: func(ctx context.Context, name string, args ...string) *exec.Cmd {
			return exec.CommandContext(ctx, "sh", "-c", `echo '{"type":"result","total_cost_usd":0.0123}'`)
		},
	})
	sess, err := d.Dispatch(context.Background(), DispatchRequest{
		Name:         "001-record",
		Prompt:       "hello",
		Provider:     "claude",
		Model:        "claude-haiku-5-5",
		WorktreePath: tmp,
		Runtime:      "podman",
		TaskKey:      "execute",
		BudgetCap:    0.50,
	})
	if err != nil {
		t.Fatal(err)
	}
	<-sess.Done()
	deadline := time.Now().Add(5 * time.Second)
	for {
		left, _ := os.ReadDir(ledger + ".reservations")
		data, _ := os.ReadFile(ledger)
		if len(left) == 0 && strings.Contains(string(data), "0.0123") {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("reservation must be released and real cost recorded; reservations left=%d ledger=%s", len(left), data)
		}
		time.Sleep(50 * time.Millisecond)
	}
}
