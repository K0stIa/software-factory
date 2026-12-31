package loop

import (
	"context"
	"errors"
	"log/slog"
	"testing"

	"github.com/poteto/noodle/event"
	"github.com/poteto/noodle/worktree"
)

type spyWorktree struct {
	mergeCalls int
}

func (s *spyWorktree) Create(string, ...worktree.CreateOpts) error   { return nil }
func (s *spyWorktree) Merge(string, ...worktree.MergeOpts) error     { s.mergeCalls++; return nil }
func (s *spyWorktree) MergeRemoteBranch(string) error                { s.mergeCalls++; return nil }
func (s *spyWorktree) Cleanup(string, ...worktree.CleanupOpts) error { return nil }
func (s *spyWorktree) HasUnmergedCommits(string) (bool, error)       { return true, nil }

type stubGateRunner struct {
	err   error
	calls int
}

func (g *stubGateRunner) Verify(_ context.Context, _ GateRequest) error {
	g.calls++
	return g.err
}

func TestMergeGateBlocksMergeOnFailure(t *testing.T) {
	wt := &spyWorktree{}
	gate := &stubGateRunner{err: errors.New("layer 4 oxlint failed")}
	l := &Loop{
		projectDir: t.TempDir(),
		runtimeDir: t.TempDir(),
		deps: Dependencies{
			Worktree:   wt,
			GateRunner: gate,
		},
		logger: slog.Default(),
		events: event.NewLoopEventWriter(t.TempDir()),
	}
	cook := &cookHandle{
		cookIdentity: cookIdentity{orderID: "001-bad", stageIndex: 0},
		worktreeName: "001-bad-0-execute",
		worktreePath: t.TempDir(),
		session:      &mockSession{id: "sess-bad"},
	}
	if err := l.mergeCookWorktree(context.Background(), cook); err == nil {
		t.Fatalf("expected merge to be blocked when deterministic gate fails")
	}
	if gate.calls != 1 {
		t.Fatalf("expected gate to be called once, got %d", gate.calls)
	}
	if wt.mergeCalls != 0 {
		t.Fatalf("Worktree.Merge must NOT be called when gate fails, got %d calls", wt.mergeCalls)
	}

	// Passing gate allows merge.
	gate.err = nil
	if err := l.mergeCookWorktree(context.Background(), cook); err != nil {
		t.Fatalf("expected merge to succeed when gate passes, got %v", err)
	}
	if wt.mergeCalls != 1 {
		t.Fatalf("expected 1 Worktree.Merge call after passing gate, got %d", wt.mergeCalls)
	}
}

func TestShellGateRunnerFailsClosedWhenScriptMissing(t *testing.T) {
	g := NewDefaultGateRunner()
	err := g.Verify(context.Background(), GateRequest{
		OrderID:      "001-missing-gate",
		ProjectDir:   t.TempDir(),
		WorktreePath: t.TempDir(),
		RuntimeDir:   t.TempDir(),
	})
	if err == nil {
		t.Fatalf("merge gate must fail closed when noodle-gate.mjs is missing")
	}
}
