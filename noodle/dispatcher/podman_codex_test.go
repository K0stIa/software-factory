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

func TestBuildPodmanArgsCodex(t *testing.T) {
	d := NewPodmanDispatcher(PodmanDispatcherConfig{FactoryDir: "/factory"})
	worker := strings.Join(d.BuildPodmanArgs("w", DispatchRequest{
		Provider: "codex", TaskKey: "execute", WorktreePath: "/tmp/wt",
	}, 0.5, []string{"-v", "/a/.codex:/home/node/.codex:Z"}, "", "do it"), " ")
	for _, want := range []string{
		"codex exec --json --ephemeral --skip-git-repo-check --color never --dangerously-bypass-approvals-and-sandbox",
		"-m gpt-6.2-sol -- do it",
		"/a/.codex:/home/node/.codex:Z",
	} {
		if !strings.Contains(worker, want) {
			t.Fatalf("codex worker args missing %q: %s", want, worker)
		}
	}
	if strings.Contains(worker, "--full-auto") || strings.Contains(worker, "claude") {
		t.Fatalf("codex worker must not use --full-auto or claude: %s", worker)
	}

	lead := strings.Join(d.BuildPodmanArgs("l", DispatchRequest{
		Provider: "codex", Model: "gpt-6.3-astra", TaskKey: "lead", WorktreePath: "/tmp/repo",
	}, 0.5, nil, "be brief", "plan"), " ")
	if !strings.Contains(lead, "/tmp/repo:/work:ro,Z") {
		t.Fatalf("codex lead must get a read-only mount: %s", lead)
	}
	if !strings.Contains(lead, "-m gpt-6.3-astra -- be brief\n\nplan") {
		t.Fatalf("codex lead must keep its model and prepend the system prompt: %s", lead)
	}

	leadDefault := strings.Join(d.BuildPodmanArgs("l2", DispatchRequest{
		Provider: "codex", TaskKey: "lead", WorktreePath: "/tmp/repo",
	}, 0.5, nil, "", "plan"), " ")
	if !strings.Contains(leadDefault, "-m gpt-6.2-sol ") {
		t.Fatalf("codex lead default model must be gpt-6.2-sol: %s", leadDefault)
	}
}

func TestCodexCostFromTokensIsEstimated(t *testing.T) {
	raw := []byte("Reading additional input from stdin.\n" +
		`{"type":"thread.started","thread_id":"x"}` + "\n" +
		`{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"DONE"}}` + "\n" +
		`{"type":"turn.completed","usage":{"input_tokens":23373,"cached_input_tokens":21253,"output_tokens":43}}` + "\n")
	c := extractCost(raw, "codex", 0.5)
	if !c.Estimated || c.Tokens != 23416 {
		t.Fatalf("codex cost must be estimated from tokens, got %+v", c)
	}
	// Uncached input 2120 + output 43 at $0.015/1k, cached input 21253 at $0.0015/1k.
	if want := 2163.0/1000*0.015 + 21253.0/1000*0.0015; c.USD < want-1e-9 || c.USD > want+1e-9 {
		t.Fatalf("codex estimate = %v, want %v (cached input at the cached rate)", c.USD, want)
	}
	if none := extractCost([]byte("boom\n"), "codex", 0.5); none.USD != 0.5 || !none.Estimated {
		t.Fatalf("codex without usage must charge the cap as estimated, got %+v", none)
	}
	if small := extractCost([]byte(`{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":10}}`), "codex", 0.5); small.USD != 0.05 {
		t.Fatalf("codex estimate floor is $0.05, got %+v", small)
	}
	if claude := extractCost([]byte(`{"type":"result","total_cost_usd":0.0123}`), "claude", 0.5); claude.USD != 0.0123 || claude.Estimated {
		t.Fatalf("claude cost must stay the reported USD, got %+v", claude)
	}
}

func TestCodexWithoutStagedAuthRefusesSpawn(t *testing.T) {
	factoryDir, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	tmp := t.TempDir()
	ledger := filepath.Join(tmp, "ledger.jsonl")
	spawned := false
	d := NewPodmanDispatcher(PodmanDispatcherConfig{
		ProjectDir: tmp,
		RuntimeDir: filepath.Join(tmp, ".noodle"),
		FactoryDir: factoryDir,
		SecretsDir: filepath.Join(tmp, "secrets"),
		LedgerPath: ledger,
		CommandRunner: func(ctx context.Context, name string, args ...string) *exec.Cmd {
			spawned = true
			return exec.CommandContext(ctx, "true")
		},
	})
	_, err = d.Dispatch(context.Background(), DispatchRequest{
		Name: "codex-no-auth", Prompt: "hello", Provider: "codex", Model: "gpt-6-luna", WorktreePath: tmp,
		Runtime: "podman", TaskKey: "execute", BudgetCap: 0.5,
	})
	if !errors.Is(err, ErrProviderAuthMissing) {
		t.Fatalf("expected ErrProviderAuthMissing, got %v", err)
	}
	if spawned {
		t.Fatal("codex container must NOT spawn without staged auth")
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		left, _ := os.ReadDir(ledger + ".reservations")
		if len(left) == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("reservation must be released after refusal, left=%d", len(left))
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestCodexDispatchRecordsEstimatedLedgerRow(t *testing.T) {
	factoryDir, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	tmp := t.TempDir()
	secrets := filepath.Join(tmp, "secrets", "codex")
	if err := os.MkdirAll(secrets, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(secrets, "auth.json"), []byte(`{"tokens":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	ledger := filepath.Join(tmp, "ledger.jsonl")
	var gotArgs []string
	d := NewPodmanDispatcher(PodmanDispatcherConfig{
		ProjectDir: tmp,
		RuntimeDir: filepath.Join(tmp, ".noodle"),
		FactoryDir: factoryDir,
		SecretsDir: filepath.Join(tmp, "secrets"),
		LedgerPath: ledger,
		CommandRunner: func(ctx context.Context, name string, args ...string) *exec.Cmd {
			gotArgs = args
			return exec.CommandContext(ctx, "sh", "-c",
				`echo '{"type":"item.completed","item":{"type":"agent_message","text":"DONE"}}'; echo '{"type":"turn.completed","usage":{"input_tokens":23373,"cached_input_tokens":21253,"output_tokens":43}}'`)
		},
	})
	sess, err := d.Dispatch(context.Background(), DispatchRequest{
		Name: "codex-record", Prompt: "hello", Provider: "codex", Model: "gpt-6-luna", WorktreePath: tmp,
		Runtime: "podman", TaskKey: "execute", BudgetCap: 0.5,
	})
	if err != nil {
		t.Fatal(err)
	}
	<-sess.Done()
	if joined := strings.Join(gotArgs, " "); !strings.Contains(joined, "codex exec --json") || !strings.Contains(joined, "/home/node/.codex:Z") {
		t.Fatalf("codex dispatch must run codex exec with staged auth, got: %s", joined)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		data, _ := os.ReadFile(ledger)
		left, _ := os.ReadDir(ledger + ".reservations")
		row := string(data)
		if len(left) == 0 && strings.Contains(row, `"cli":"codex"`) && strings.Contains(row, `"tokens":23416`) && strings.Contains(row, `"estimated":true`) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("ledger must record codex tokens and estimated cost; reservations left=%d ledger=%s", len(left), row)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestCodexCachedInputBilledBelowInputRate(t *testing.T) {
	raw := []byte(`{"type":"turn.completed","usage":{"input_tokens":600000,"cached_input_tokens":560000,"output_tokens":20000}}` + "\n")
	c := extractCost(raw, "codex", 20)
	full := 620000.0 / 1000 * 0.015
	want := 60000.0/1000*0.015 + 560000.0/1000*0.0015
	if c.USD >= full {
		t.Fatalf("cached input must be billed below the input rate: got %v, full-rate %v", c.USD, full)
	}
	if c.USD < want-1e-9 || c.USD > want+1e-9 {
		t.Fatalf("codex estimate = %v, want %v", c.USD, want)
	}
	if c.Tokens != 620000 {
		t.Fatalf("ledger tokens must stay input+output, got %d", c.Tokens)
	}
	over := extractCost([]byte(`{"type":"turn.completed","usage":{"input_tokens":100000,"cached_input_tokens":500000,"output_tokens":0}}`), "codex", 20)
	if over.USD < 100000.0/1000*0.0015-1e-9 || over.USD > 100000.0/1000*0.0015+1e-9 {
		t.Fatalf("cached input must be clamped to input tokens, got %v", over.USD)
	}
}
