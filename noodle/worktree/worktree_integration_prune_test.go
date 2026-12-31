package worktree

import (
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestIntegrationBranchExplicit(t *testing.T) {
	t.Parallel()
	app := &App{Root: "/unused", IntegrationBranch: "develop"}
	got := app.integrationBranch()
	if got != "develop" {
		t.Errorf("integrationBranch() = %q, want %q", got, "develop")
	}
}

func TestIntegrationBranchFallsBackToMain(t *testing.T) {
	skipWorktreeIntegrationShort(t)

	// No explicit config, no remote HEAD — should fall back to "main".
	dir := setupTestRepo(t)

	app := &App{Root: dir}
	got := app.integrationBranch()
	if got != "main" {
		t.Errorf("integrationBranch() = %q, want %q", got, "main")
	}
}

func TestIntegrationBranchAutoDiscovery(t *testing.T) {
	t.Parallel()
	skipWorktreeIntegrationShort(t)

	dir := setupTestRepo(t)

	// Set up a fake remote with a non-main HEAD.
	runGitIn(t, dir, "checkout", "-b", "develop")
	runGitIn(t, dir, "checkout", "main")
	// Create a bare clone as the "remote".
	bare := t.TempDir()
	cmd := exec.Command("git", "clone", "--bare", dir, bare)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("bare clone failed: %s\n%s", err, out)
	}
	// Point the bare repo HEAD at develop.
	runGitIn(t, bare, "symbolic-ref", "HEAD", "refs/heads/develop")

	// Now set up the local repo to use the bare as origin.
	runGitIn(t, dir, "remote", "add", "origin", bare)
	runGitIn(t, dir, "fetch", "origin")
	runGitIn(t, dir, "remote", "set-head", "origin", "-a")

	app := &App{Root: dir}
	got := app.integrationBranch()
	if got != "develop" {
		t.Errorf("integrationBranch() = %q, want %q (auto-discovered from remote HEAD)", got, "develop")
	}
}

func TestMergeUsesIntegrationBranch(t *testing.T) {
	t.Parallel()
	skipWorktreeIntegrationShort(t)

	dir := setupTestRepo(t)

	// Rename the default branch to "develop".
	runGitIn(t, dir, "branch", "-M", "develop")

	app := &App{Root: dir, IntegrationBranch: "develop"}

	if err := app.Create("feat-on-develop"); err != nil {
		t.Fatalf("Create failed: %v", err)
	}

	wtPath := WorktreePath(dir, "feat-on-develop")
	writeFile(t, filepath.Join(wtPath, "develop-feat.txt"), "feature on develop")
	runGitIn(t, wtPath, "add", "develop-feat.txt")
	runGitIn(t, wtPath, "commit", "-m", "add feature on develop")

	if err := app.Merge("feat-on-develop"); err != nil {
		t.Fatalf("Merge failed: %v", err)
	}

	if !fileExists(filepath.Join(dir, "develop-feat.txt")) {
		t.Error("merged file not found on develop branch")
	}
}

func TestCleanupUsesIntegrationBranch(t *testing.T) {
	t.Parallel()
	skipWorktreeIntegrationShort(t)

	dir := setupTestRepo(t)

	// Rename the default branch to "trunk".
	runGitIn(t, dir, "branch", "-M", "trunk")

	app := &App{Root: dir, IntegrationBranch: "trunk"}

	if err := app.Create("cleanup-trunk"); err != nil {
		t.Fatalf("Create failed: %v", err)
	}

	wtPath := WorktreePath(dir, "cleanup-trunk")
	writeFile(t, filepath.Join(wtPath, "work.txt"), "trunk work")
	runGitIn(t, wtPath, "add", "work.txt")
	runGitIn(t, wtPath, "commit", "-m", "add work on trunk")

	// Cleanup without --force should fail (has unmerged commits).
	err := app.Cleanup("cleanup-trunk")
	if err == nil {
		t.Error("expected error for unmerged commits without --force")
	}

	// Force cleanup should succeed.
	if err := app.Cleanup("cleanup-trunk", CleanupOpts{Force: true}); err != nil {
		t.Fatalf("Cleanup --force failed: %v", err)
	}

	if fileExists(wtPath) {
		t.Error("worktree still exists after force cleanup")
	}
}

func TestMergeLandsOnIntegrationBranchFromOtherBranch(t *testing.T) {
	t.Parallel()
	skipWorktreeIntegrationShort(t)

	dir := setupTestRepo(t)

	// Create "develop" branch but stay on main.
	runGitIn(t, dir, "checkout", "-b", "develop")
	runGitIn(t, dir, "checkout", "main")

	// App configured for develop, but repo is on main.
	app := &App{Root: dir, IntegrationBranch: "develop"}

	if err := app.Create("wrong-branch"); err != nil {
		t.Fatalf("Create failed: %v", err)
	}

	commitFileIn(t, WorktreePath(dir, "wrong-branch"), "wrong-branch.txt", "landed")
	if err := app.Merge("wrong-branch"); err != nil {
		t.Fatalf("merge into develop while on main must succeed: %v", err)
	}
	if got := gitOutputIn(t, dir, "branch", "--show-current"); got != "main" {
		t.Errorf("root checkout moved to %q, expected main", got)
	}
	if !branchHasFile(t, dir, "develop", "wrong-branch.txt") {
		t.Error("wrong-branch.txt not landed on develop")
	}
}

func TestMergeIntoTargetBranch(t *testing.T) {
	t.Parallel()
	skipWorktreeIntegrationShort(t)

	dir := setupTestRepo(t)
	app := &App{Root: dir, Quiet: true}

	// Create a "lead-work" branch to act as the target, and check it out.
	runGitIn(t, dir, "checkout", "-b", "lead-work")

	// Create a worktree (sub-agent work) off of lead-work.
	if err := app.Create("sub-work"); err != nil {
		t.Fatalf("Create failed: %v", err)
	}

	// Commit in the sub-work worktree.
	wtPath := WorktreePath(dir, "sub-work")
	writeFile(t, filepath.Join(wtPath, "sub-feature.txt"), "sub-agent work")
	runGitIn(t, wtPath, "add", "sub-feature.txt")
	runGitIn(t, wtPath, "commit", "-m", "add sub-feature")

	// Merge sub-work into lead-work (not main).
	if err := app.Merge("sub-work", MergeOpts{Into: "lead-work"}); err != nil {
		t.Fatalf("Merge --into lead-work failed: %v", err)
	}

	// File should exist on lead-work.
	if !fileExists(filepath.Join(dir, "sub-feature.txt")) {
		t.Error("merged file not found on lead-work branch")
	}

	// Should still be on lead-work.
	branch := gitOutputIn(t, dir, "branch", "--show-current")
	if strings.TrimSpace(branch) != "lead-work" {
		t.Errorf("expected to be on lead-work, got %q", branch)
	}

	// Worktree should be cleaned up.
	if fileExists(wtPath) {
		t.Error("worktree directory still exists after merge")
	}
}

func TestMergeIntoTargetFromOtherCurrentBranch(t *testing.T) {
	t.Parallel()
	skipWorktreeIntegrationShort(t)

	dir := setupTestRepo(t)
	app := &App{Root: dir, Quiet: true}

	// Stay on main, but try to merge --into a different branch.
	runGitIn(t, dir, "checkout", "-b", "lead-work")
	runGitIn(t, dir, "checkout", "main")

	if err := app.Create("sub-work-2"); err != nil {
		t.Fatalf("Create failed: %v", err)
	}

	// Merge into lead-work while on main: lands on lead-work, main checkout untouched.
	commitFileIn(t, WorktreePath(dir, "sub-work-2"), "sub-2.txt", "landed")
	if err := app.Merge("sub-work-2", MergeOpts{Into: "lead-work"}); err != nil {
		t.Fatalf("merge --into lead-work while on main must succeed: %v", err)
	}
	if got := gitOutputIn(t, dir, "branch", "--show-current"); got != "main" {
		t.Errorf("root checkout moved to %q, expected main", got)
	}
	if !branchHasFile(t, dir, "lead-work", "sub-2.txt") {
		t.Error("sub-2.txt not landed on lead-work")
	}
	if branchHasFile(t, dir, "main", "sub-2.txt") {
		t.Error("sub-2.txt leaked into main")
	}
}

func commitFileIn(t *testing.T, dir, name, content string) {
	t.Helper()
	writeFile(t, filepath.Join(dir, name), content)
	runGitIn(t, dir, "add", name)
	runGitIn(t, dir, "commit", "-m", "add "+name)
}

func branchHasFile(t *testing.T, dir, branch, name string) bool {
	t.Helper()
	cmd := exec.Command("git", "cat-file", "-e", branch+":"+name)
	cmd.Dir = dir
	return cmd.Run() == nil
}

// TestMergeIntoTargetLeavesRootUntouched: the root checkout is on another branch, on a
// detached HEAD, or dirty; merge --into must land on the target and leave the root
// HEAD, branch, and working tree exactly as they were.
func TestMergeIntoTargetLeavesRootUntouched(t *testing.T) {
	for _, start := range []string{"other-branch", "detached", "dirty"} {
		t.Run(start, func(t *testing.T) {
			t.Parallel()
			skipWorktreeIntegrationShort(t)
			dir := setupTestRepo(t)
			app := &App{Root: dir, Quiet: true}
			runGitIn(t, dir, "branch", "sf-target")
			switch start {
			case "other-branch":
				runGitIn(t, dir, "checkout", "-b", "other")
			case "detached":
				runGitIn(t, dir, "checkout", "--detach")
			case "dirty":
				runGitIn(t, dir, "checkout", "-b", "other")
			}
			if err := app.Create("feature"); err != nil {
				t.Fatalf("Create failed: %v", err)
			}
			commitFileIn(t, WorktreePath(dir, "feature"), "feature.txt", "feature")
			if start == "dirty" {
				writeFile(t, filepath.Join(dir, "local-edit.txt"), "uncommitted")
				runGitIn(t, dir, "add", "local-edit.txt")
				writeFile(t, filepath.Join(dir, "README.md"), "dirty edit\n")
			}
			headBefore := gitOutputIn(t, dir, "rev-parse", "HEAD")
			branchBefore := gitOutputIn(t, dir, "branch", "--show-current")
			statusBefore := gitOutputIn(t, dir, "status", "--porcelain")

			if err := app.Merge("feature", MergeOpts{Into: "sf-target"}); err != nil {
				t.Fatalf("merge --into sf-target (%s) failed: %v", start, err)
			}
			if !branchHasFile(t, dir, "sf-target", "feature.txt") {
				t.Error("feature.txt not landed on sf-target")
			}
			if got := gitOutputIn(t, dir, "rev-parse", "HEAD"); got != headBefore {
				t.Errorf("root HEAD changed: %s -> %s", headBefore, got)
			}
			if got := gitOutputIn(t, dir, "branch", "--show-current"); got != branchBefore {
				t.Errorf("root branch changed: %q -> %q", branchBefore, got)
			}
			if got := gitOutputIn(t, dir, "status", "--porcelain"); got != statusBefore {
				t.Errorf("root working tree changed:\n%s\nwas:\n%s", got, statusBefore)
			}
			if fileExists(WorktreePath(dir, "feature")) {
				t.Error("feature worktree not cleaned up")
			}
		})
	}
}

func TestListUsesIntegrationBranch(t *testing.T) {
	t.Parallel()
	skipWorktreeIntegrationShort(t)

	dir := setupTestRepo(t)

	// Rename the default branch to "trunk".
	runGitIn(t, dir, "branch", "-M", "trunk")

	app := &App{Root: dir, IntegrationBranch: "trunk"}

	if err := app.Create("list-trunk"); err != nil {
		t.Fatalf("Create failed: %v", err)
	}

	// List should not error (exercises countUnmergedCommits with custom branch).
	if err := app.List(); err != nil {
		t.Fatalf("List failed: %v", err)
	}
}

func TestPruneRemovesPatchEquivalentWorktrees(t *testing.T) {
	t.Parallel()
	skipWorktreeIntegrationShort(t)

	dir := setupTestRepo(t)
	app := &App{Root: dir}

	if err := app.Create("prune-eq"); err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	wtPath := WorktreePath(dir, "prune-eq")

	writeFile(t, filepath.Join(wtPath, "equivalent.txt"), "equivalent content")
	runGitIn(t, wtPath, "add", "equivalent.txt")
	runGitIn(t, wtPath, "commit", "-m", "equivalent change")
	branchCommit := gitOutputIn(t, wtPath, "rev-parse", "HEAD")

	// Land equivalent content on main with a different commit hash.
	runGitIn(t, dir, "cherry-pick", branchCommit)

	if err := app.Prune(); err != nil {
		t.Fatalf("Prune failed: %v", err)
	}

	if fileExists(wtPath) {
		t.Fatal("patch-equivalent worktree should be removed by prune")
	}
	branches := gitOutputIn(t, dir, "branch", "--list", "prune-eq")
	if strings.TrimSpace(branches) != "" {
		t.Fatalf("branch prune-eq should be removed, got %q", branches)
	}
}

func TestPruneRemovesPatchEquivalentNoodlePrefixedWorktrees(t *testing.T) {
	t.Parallel()
	skipWorktreeIntegrationShort(t)

	dir := setupTestRepo(t)
	app := &App{Root: dir}
	name := "prune-prefixed-eq"
	branch := "noodle/" + name

	wtPath := createWorktreeWithBranch(t, dir, name, branch)
	writeFile(t, filepath.Join(wtPath, "equivalent-prefixed.txt"), "equivalent prefixed content")
	runGitIn(t, wtPath, "add", "equivalent-prefixed.txt")
	runGitIn(t, wtPath, "commit", "-m", "equivalent prefixed change")
	branchCommit := gitOutputIn(t, wtPath, "rev-parse", "HEAD")

	// Land equivalent content on main with a different commit hash.
	runGitIn(t, dir, "cherry-pick", branchCommit)

	if err := app.Prune(); err != nil {
		t.Fatalf("Prune failed: %v", err)
	}

	if fileExists(wtPath) {
		t.Fatal("patch-equivalent prefixed worktree should be removed by prune")
	}
	branches := gitOutputIn(t, dir, "branch", "--list", branch)
	if strings.TrimSpace(branches) != "" {
		t.Fatalf("prefixed branch should be removed, got %q", branches)
	}
}

func TestPruneSkipsUnmergedWorktrees(t *testing.T) {
	t.Parallel()
	skipWorktreeIntegrationShort(t)

	dir := setupTestRepo(t)
	app := &App{Root: dir}

	if err := app.Create("prune-keep"); err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	wtPath := WorktreePath(dir, "prune-keep")

	writeFile(t, filepath.Join(wtPath, "keep.txt"), "keep me")
	runGitIn(t, wtPath, "add", "keep.txt")
	runGitIn(t, wtPath, "commit", "-m", "keep change")

	if err := app.Prune(); err != nil {
		t.Fatalf("Prune failed: %v", err)
	}

	if !fileExists(wtPath) {
		t.Fatal("unmerged worktree should not be removed by prune")
	}
	branches := gitOutputIn(t, dir, "branch", "--list", "prune-keep")
	if strings.TrimSpace(branches) == "" {
		t.Fatal("unmerged branch prune-keep should remain after prune")
	}
}

func TestPruneSkipsUnmergedNestedWorktrees(t *testing.T) {
	t.Parallel()
	skipWorktreeIntegrationShort(t)

	dir := setupTestRepo(t)
	app := &App{Root: dir}
	name := "feature/prune-keep"

	if err := app.Create(name); err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	wtPath := WorktreePath(dir, name)

	writeFile(t, filepath.Join(wtPath, "keep-nested.txt"), "keep nested worktree")
	runGitIn(t, wtPath, "add", "keep-nested.txt")
	runGitIn(t, wtPath, "commit", "-m", "keep nested change")

	if err := app.Prune(); err != nil {
		t.Fatalf("Prune failed: %v", err)
	}

	if !fileExists(wtPath) {
		t.Fatal("unmerged nested worktree should not be removed by prune")
	}
	branches := gitOutputIn(t, dir, "branch", "--list", name)
	if strings.TrimSpace(branches) == "" {
		t.Fatalf("unmerged nested branch %s should remain after prune", name)
	}
}

// TestMergeRefusesDirtyRootOnTarget: the root has the target checked out and is dirty;
// the merge must refuse instead of moving the checked-out branch under the edits.
func TestMergeRefusesDirtyRootOnTarget(t *testing.T) {
	t.Parallel()
	skipWorktreeIntegrationShort(t)
	dir := setupTestRepo(t)
	app := &App{Root: dir, Quiet: true}
	runGitIn(t, dir, "checkout", "-b", "sf-target")
	if err := app.Create("feature"); err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	commitFileIn(t, WorktreePath(dir, "feature"), "feature.txt", "feature")
	commitFileIn(t, dir, "tracked.txt", "committed")
	writeFile(t, filepath.Join(dir, "tracked.txt"), "uncommitted edit")
	headBefore := gitOutputIn(t, dir, "rev-parse", "sf-target")
	statusBefore := gitOutputIn(t, dir, "status", "--porcelain")
	err := app.Merge("feature", MergeOpts{Into: "sf-target"})
	if err == nil || !strings.Contains(err.Error(), "uncommitted changes on sf-target") {
		t.Fatalf("dirty root on target must be refused, got: %v", err)
	}
	if got := gitOutputIn(t, dir, "rev-parse", "sf-target"); got != headBefore {
		t.Errorf("sf-target moved: %s -> %s", headBefore, got)
	}
	if got := gitOutputIn(t, dir, "status", "--porcelain"); got != statusBefore {
		t.Errorf("root working tree changed:\n%s\nwas:\n%s", got, statusBefore)
	}
}

// TestMergeIntoBranchCheckedOutInLinkedWorktree: the target is checked out in another
// linked worktree; the merge must advance that worktree together with its branch.
func TestMergeIntoBranchCheckedOutInLinkedWorktree(t *testing.T) {
	t.Parallel()
	skipWorktreeIntegrationShort(t)
	dir := setupTestRepo(t)
	app := &App{Root: dir, Quiet: true}
	runGitIn(t, dir, "checkout", "-b", "other")
	lead := filepath.Join(t.TempDir(), "lead")
	runGitIn(t, dir, "worktree", "add", "-b", "lead-work", lead)
	if err := app.Create("feature"); err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	commitFileIn(t, WorktreePath(dir, "feature"), "feature.txt", "feature")
	rootBefore := gitOutputIn(t, dir, "rev-parse", "HEAD")

	if err := app.Merge("feature", MergeOpts{Into: "lead-work"}); err != nil {
		t.Fatalf("merge --into lead-work failed: %v", err)
	}
	if !fileExists(filepath.Join(lead, "feature.txt")) {
		t.Error("feature.txt missing from the lead-work worktree")
	}
	if got := gitOutputIn(t, lead, "status", "--porcelain"); got != "" {
		t.Errorf("lead-work worktree out of sync with its branch:\n%s", got)
	}
	if got := gitOutputIn(t, dir, "rev-parse", "HEAD"); got != rootBefore {
		t.Errorf("root HEAD moved: %s -> %s", rootBefore, got)
	}

	// A dirty linked target worktree is refused.
	if err := app.Create("feature-2"); err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	commitFileIn(t, WorktreePath(dir, "feature-2"), "feature-2.txt", "feature 2")
	commitFileIn(t, lead, "lead-tracked.txt", "committed")
	writeFile(t, filepath.Join(lead, "lead-tracked.txt"), "uncommitted edit")
	tipBefore := gitOutputIn(t, dir, "rev-parse", "lead-work")
	err := app.Merge("feature-2", MergeOpts{Into: "lead-work"})
	if err == nil || !strings.Contains(err.Error(), "uncommitted changes") {
		t.Fatalf("dirty linked target worktree must be refused, got: %v", err)
	}
	if got := gitOutputIn(t, dir, "rev-parse", "lead-work"); got != tipBefore {
		t.Errorf("lead-work moved: %s -> %s", tipBefore, got)
	}
}
