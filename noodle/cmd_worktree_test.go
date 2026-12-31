package main

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/poteto/noodle/loop"

	"github.com/poteto/noodle/worktree"
)

func TestWorktreeCreateDispatches(t *testing.T) {
	originalFactory := newWorktreeCommandApp
	t.Cleanup(func() {
		newWorktreeCommandApp = originalFactory
	})

	fake := &fakeWorktreeCommandApp{}
	newWorktreeCommandApp = func() (worktreeCommandApp, error) {
		return fake, nil
	}

	cmd := newWorktreeCmd(nil)
	cmd.SilenceErrors = true
	cmd.SilenceUsage = true
	cmd.SetArgs([]string{"create", "feat-a"})
	if err := cmd.ExecuteContext(context.Background()); err != nil {
		t.Fatalf("worktree create: %v", err)
	}
	if fake.createName != "feat-a" {
		t.Fatalf("create name = %q", fake.createName)
	}
	if fake.createFrom != "" {
		t.Fatalf("create from = %q, want empty", fake.createFrom)
	}
}

func TestWorktreeCreateFromFlag(t *testing.T) {
	originalFactory := newWorktreeCommandApp
	t.Cleanup(func() {
		newWorktreeCommandApp = originalFactory
	})

	fake := &fakeWorktreeCommandApp{}
	newWorktreeCommandApp = func() (worktreeCommandApp, error) {
		return fake, nil
	}

	cmd := newWorktreeCmd(nil)
	cmd.SilenceErrors = true
	cmd.SilenceUsage = true
	cmd.SetArgs([]string{"create", "--from", "develop", "feat-b"})
	if err := cmd.ExecuteContext(context.Background()); err != nil {
		t.Fatalf("worktree create --from: %v", err)
	}
	if fake.createName != "feat-b" {
		t.Fatalf("create name = %q, want %q", fake.createName, "feat-b")
	}
	if fake.createFrom != "develop" {
		t.Fatalf("create from = %q, want %q", fake.createFrom, "develop")
	}
}

func TestWorktreeCleanupWithForce(t *testing.T) {
	originalFactory := newWorktreeCommandApp
	t.Cleanup(func() {
		newWorktreeCommandApp = originalFactory
	})

	fake := &fakeWorktreeCommandApp{}
	newWorktreeCommandApp = func() (worktreeCommandApp, error) {
		return fake, nil
	}

	cmd := newWorktreeCmd(nil)
	cmd.SilenceErrors = true
	cmd.SilenceUsage = true
	cmd.SetArgs([]string{"cleanup", "--force", "feat-a"})
	if err := cmd.ExecuteContext(context.Background()); err != nil {
		t.Fatalf("worktree cleanup: %v", err)
	}
	if fake.cleanupName != "feat-a" {
		t.Fatalf("cleanup name = %q", fake.cleanupName)
	}
	if !fake.cleanupForce {
		t.Fatal("expected cleanup force=true")
	}
}

type stubPreMergeGate struct {
	err   error
	calls int
}

func (g *stubPreMergeGate) Verify(_ context.Context, _ loop.GateRequest) error {
	g.calls++
	return g.err
}

func stubGateForTest(t *testing.T, err error) *stubPreMergeGate {
	t.Helper()
	g := &stubPreMergeGate{err: err}
	orig := preMergeGate
	preMergeGate = g
	t.Cleanup(func() { preMergeGate = orig })
	return g
}

func TestWorktreeMergeIntoFlag(t *testing.T) {
	stubGateForTest(t, nil)
	originalFactory := newWorktreeCommandApp
	t.Cleanup(func() {
		newWorktreeCommandApp = originalFactory
	})

	fake := &fakeWorktreeCommandApp{}
	newWorktreeCommandApp = func() (worktreeCommandApp, error) {
		return fake, nil
	}

	cmd := newWorktreeCmd(nil)
	cmd.SilenceErrors = true
	cmd.SilenceUsage = true
	cmd.SetArgs([]string{"merge", "--into", "feature-branch", "my-wt"})
	if err := cmd.ExecuteContext(context.Background()); err != nil {
		t.Fatalf("worktree merge --into: %v", err)
	}
	if fake.mergeName != "my-wt" {
		t.Fatalf("merge name = %q, want %q", fake.mergeName, "my-wt")
	}
	if fake.mergeInto != "feature-branch" {
		t.Fatalf("merge into = %q, want %q", fake.mergeInto, "feature-branch")
	}
}

func TestWorktreeMergeDefaultInto(t *testing.T) {
	stubGateForTest(t, nil)
	originalFactory := newWorktreeCommandApp
	t.Cleanup(func() {
		newWorktreeCommandApp = originalFactory
	})

	fake := &fakeWorktreeCommandApp{}
	newWorktreeCommandApp = func() (worktreeCommandApp, error) {
		return fake, nil
	}

	cmd := newWorktreeCmd(nil)
	cmd.SilenceErrors = true
	cmd.SilenceUsage = true
	cmd.SetArgs([]string{"merge", "my-wt"})
	if err := cmd.ExecuteContext(context.Background()); err != nil {
		t.Fatalf("worktree merge: %v", err)
	}
	if fake.mergeName != "my-wt" {
		t.Fatalf("merge name = %q, want %q", fake.mergeName, "my-wt")
	}
	if fake.mergeInto != "" {
		t.Fatalf("merge into = %q, want empty", fake.mergeInto)
	}
}

func TestWorktreeHookBypassesAppFactory(t *testing.T) {
	originalFactory := newWorktreeCommandApp
	originalHook := runWorktreeHook
	t.Cleanup(func() {
		newWorktreeCommandApp = originalFactory
		runWorktreeHook = originalHook
	})

	factoryCalled := false
	newWorktreeCommandApp = func() (worktreeCommandApp, error) {
		factoryCalled = true
		return &fakeWorktreeCommandApp{}, nil
	}

	hookCalled := false
	runWorktreeHook = func(_ io.Reader, _ io.Writer) error {
		hookCalled = true
		return nil
	}

	cmd := newWorktreeCmd(nil)
	cmd.SilenceErrors = true
	cmd.SilenceUsage = true
	cmd.SetArgs([]string{"hook"})
	if err := cmd.ExecuteContext(context.Background()); err != nil {
		t.Fatalf("worktree hook: %v", err)
	}
	if factoryCalled {
		t.Fatal("expected hook to bypass worktree app factory")
	}
	if !hookCalled {
		t.Fatal("expected hook handler call")
	}
}

type fakeWorktreeCommandApp struct {
	createName   string
	createFrom   string
	execName     string
	execArgs     []string
	mergeName    string
	mergeInto    string
	cleanupName  string
	cleanupForce bool
	listCalled   bool
	pruneCalled  bool
}

func (f *fakeWorktreeCommandApp) Create(name string, opts ...worktree.CreateOpts) error {
	f.createName = name
	if len(opts) > 0 {
		f.createFrom = opts[0].From
	}
	return nil
}

func (f *fakeWorktreeCommandApp) Exec(name string, args []string) error {
	f.execName = name
	f.execArgs = args
	return nil
}

func (f *fakeWorktreeCommandApp) Merge(name string, opts ...worktree.MergeOpts) error {
	f.mergeName = name
	if len(opts) > 0 {
		f.mergeInto = opts[0].Into
	}
	return nil
}

func (f *fakeWorktreeCommandApp) Cleanup(name string, opts ...worktree.CleanupOpts) error {
	f.cleanupName = name
	if len(opts) > 0 {
		f.cleanupForce = opts[0].Force
	}
	return nil
}

func (f *fakeWorktreeCommandApp) List() error {
	f.listCalled = true
	return nil
}

func (f *fakeWorktreeCommandApp) Prune() error {
	f.pruneCalled = true
	return nil
}

func TestWorktreeMergeCmdBlockedWhenGateFails(t *testing.T) {
	originalFactory := newWorktreeCommandApp
	t.Cleanup(func() { newWorktreeCommandApp = originalFactory })
	fake := &fakeWorktreeCommandApp{}
	newWorktreeCommandApp = func() (worktreeCommandApp, error) { return fake, nil }
	gate := stubGateForTest(t, errors.New("layer 4 failed"))

	cmd := newWorktreeCmd(nil)
	cmd.SilenceErrors = true
	cmd.SilenceUsage = true
	cmd.SetArgs([]string{"merge", "my-wt"})
	if err := cmd.ExecuteContext(context.Background()); err == nil {
		t.Fatal("merge must fail when the pre-merge gate fails")
	}
	if gate.calls != 1 {
		t.Fatalf("gate calls = %d, want 1", gate.calls)
	}
	if fake.mergeName != "" {
		t.Fatalf("merge ran despite gate failure: %q", fake.mergeName)
	}
}

// Real gate, real git worktree: a worktree that breaks Layer 4 must not merge,
// and a missing gate script must fail closed.
func TestWorktreeMergeCmdRealGateBlocksAndFailsClosed(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	root := t.TempDir()
	git := func(args ...string) {
		c := exec.Command("git", args...)
		c.Dir = root
		c.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t")
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	git("init", "-q", "-b", "main")
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	git("add", "-A")
	git("commit", "-q", "-m", "init")
	wt := filepath.Join(root, ".worktrees", "bad")
	git("worktree", "add", "-q", "-b", "noodle/bad", wt)
	if err := os.WriteFile(filepath.Join(wt, "b.txt"), []byte("b\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	git("-C", wt, "add", "-A")
	git("-C", wt, "commit", "-q", "-m", "bad change")

	marker := filepath.Join(root, "gate-ran")
	t.Setenv("SF_GATE_CMD", "touch "+marker+"; exit 1")
	old, _ := os.Getwd()
	if err := os.Chdir(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chdir(old) })

	merge := func() error {
		cmd := newWorktreeCmd(nil)
		cmd.SilenceErrors = true
		cmd.SilenceUsage = true
		cmd.SetArgs([]string{"merge", "bad"})
		return cmd.ExecuteContext(context.Background())
	}
	if err := merge(); err == nil {
		t.Fatal("merge succeeded although the gate failed")
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatal("gate did not run before merge")
	}
	if out, _ := exec.Command("git", "-C", root, "log", "--oneline", "main").Output(); strings.Contains(string(out), "bad change") {
		t.Fatal("bad change landed on main without passing the gate")
	}

	// Missing gate script fails closed.
	t.Setenv("SF_GATE_CMD", "")
	t.Setenv("SF_FACTORY_DIR", t.TempDir())
	if err := merge(); err == nil || !strings.Contains(err.Error(), "missing") {
		t.Fatalf("missing gate script must block merge, got %v", err)
	}
	if out, _ := exec.Command("git", "-C", root, "log", "--oneline", "main").Output(); strings.Contains(string(out), "bad change") {
		t.Fatal("bad change landed on main with missing gate script")
	}
}
