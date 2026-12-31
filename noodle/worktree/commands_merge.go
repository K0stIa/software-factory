package worktree

import (
	"fmt"
	"os"
	"strings"
)

// MergeOpts holds optional parameters for Merge.
type MergeOpts struct {
	// Into overrides the integration branch for this merge.
	Into string
}

// Merge rebases the worktree branch onto a target branch, merges, and cleans up.
func (a *App) Merge(name string, opts ...MergeOpts) error {
	var o MergeOpts
	if len(opts) > 0 {
		o = opts[0]
	}
	base := a.integrationBranch()
	if o.Into != "" {
		base = o.Into
	}
	wtPath := WorktreePath(a.Root, name)
	mergeBranch := a.resolveBranchName(name)
	if err := a.acquireMergeLock(); err != nil {
		return err
	}
	defer a.releaseMergeLock()

	if _, err := os.Stat(wtPath); os.IsNotExist(err) {
		return fmt.Errorf("worktree '%s' does not exist at %s", name, wtPath)
	}
	if err := a.assertCWDSafe(name); err != nil {
		return err
	}

	// The merge lands in the root checkout only when the root has the target branch
	// checked out and is clean. Otherwise it lands on the target branch ref without
	// checking anything out in the root or touching its HEAD or working tree.
	branch, _ := a.gitOutput("branch", "--show-current")
	inRoot := branch == base && a.assertRootClean() == nil
	linkedTarget := ""
	if branch == base && !inRoot {
		// The root has the target checked out but is dirty: moving the branch under it
		// would mix the merged changes into the user's uncommitted edits. Refuse, as before.
		return fmt.Errorf("root checkout has uncommitted changes on %s — commit or stash before merging", base)
	}
	if !inRoot {
		var err error
		linkedTarget, err = a.linkedWorktreeOnBranch(base)
		if err != nil {
			return err
		}
	}

	cherry, err := a.gitOutput("cherry", base, mergeBranch)
	if err != nil {
		return fmt.Errorf("cannot compare %s with %s: %w", mergeBranch, base, err)
	}
	commits := 0
	for _, line := range strings.Split(cherry, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "+") {
			commits++
		}
	}
	if commits == 0 {
		a.info(fmt.Sprintf("No commits on '%s' — nothing to merge", name))
		a.info(fmt.Sprintf("Use '%s cleanup %s' to remove without merging", a.cmdName(), name))
		return nil
	}
	a.info(fmt.Sprintf("%d commit(s) to merge", commits))

	stashed := false
	unstaged := a.git("-C", wtPath, "diff", "--quiet").Run() != nil
	staged := a.git("-C", wtPath, "diff", "--cached", "--quiet").Run() != nil
	if unstaged || staged {
		a.info("Stashing worktree changes before rebase...")
		if a.git("-C", wtPath, "stash", "--include-untracked", "--quiet").Run() == nil {
			stashed = true
		}
	}

	a.info(fmt.Sprintf("Rebasing %s onto %s...", name, base))
	if err := a.git("-C", wtPath, "rebase", base).Run(); err != nil {
		if stashed {
			_ = a.git("-C", wtPath, "rebase", "--abort").Run()
			_ = a.git("-C", wtPath, "stash", "pop", "--quiet").Run()
		}
		if a.hasMergeConflicts(wtPath) {
			return &MergeConflictError{Branch: mergeBranch, Err: err}
		}
		return fmt.Errorf("rebase failed — resolve conflicts manually in %s", wtPath)
	}

	if stashed {
		_ = a.git("-C", wtPath, "stash", "pop", "--quiet").Run()
	}

	a.info(fmt.Sprintf("Merging %s into %s...", mergeBranch, base))
	if inRoot {
		if err := a.gitRun("merge", mergeBranch); err != nil {
			if a.hasMergeConflicts(a.Root) {
				return &MergeConflictError{Branch: mergeBranch, Err: err}
			}
			return fmt.Errorf("merge failed: %w", err)
		}
	} else if linkedTarget != "" {
		// The target is checked out in another linked worktree: merge inside it so its
		// index and working tree advance with the branch.
		if err := a.git("-C", linkedTarget, "diff", "--quiet").Run(); err != nil {
			return fmt.Errorf("worktree %s has %s checked out with uncommitted changes — commit or stash before merging", linkedTarget, base)
		}
		if err := a.git("-C", linkedTarget, "diff", "--cached", "--quiet").Run(); err != nil {
			return fmt.Errorf("worktree %s has %s checked out with uncommitted changes — commit or stash before merging", linkedTarget, base)
		}
		if err := a.gitRun("-C", linkedTarget, "merge", mergeBranch); err != nil {
			if a.hasMergeConflicts(linkedTarget) {
				return &MergeConflictError{Branch: mergeBranch, Err: err}
			}
			return fmt.Errorf("merge failed: %w", err)
		}
	} else if err := a.mergeIntoRef(base, mergeBranch); err != nil {
		return err
	}

	warnings := a.cleanupWorktreeAndBranch(wtPath, mergeBranch, false)

	if inRoot {
		a.installDeps(a.Root)
	}
	for _, warning := range warnings {
		a.warnf("WARNING: %s\n", warning)
	}

	a.printf("\nDone. %s merged into %s and cleaned up.\n", name, base)
	return nil
}

// linkedWorktreeOnBranch returns the path of a linked worktree (not the root) that has
// branch checked out, or "" when the branch is not checked out anywhere.
func (a *App) linkedWorktreeOnBranch(branch string) (string, error) {
	out, err := a.gitOutput("worktree", "list", "--porcelain")
	if err != nil {
		return "", fmt.Errorf("cannot list worktrees: %w", err)
	}
	current := ""
	for _, line := range strings.Split(out, "\n") {
		if strings.HasPrefix(line, "worktree ") {
			current = strings.TrimPrefix(line, "worktree ")
		} else if line == "branch refs/heads/"+branch && current != "" && canonicalPath(current) != canonicalPath(a.Root) {
			return current, nil
		}
	}
	return "", nil
}

// mergeIntoRef advances the local branch base to mergeBranch without touching any
// checkout. After the rebase onto base the merge is a fast-forward; if base moved
// meanwhile, the compare-and-swap fails instead of overwriting it.
func (a *App) mergeIntoRef(base, mergeBranch string) error {
	baseTip, err := a.gitOutput("rev-parse", "--verify", "refs/heads/"+base)
	if err != nil {
		return fmt.Errorf("target branch %s not found: %w", base, err)
	}
	tip, err := a.gitOutput("rev-parse", "--verify", "refs/heads/"+mergeBranch)
	if err != nil {
		return fmt.Errorf("cannot resolve %s: %w", mergeBranch, err)
	}
	if err := a.git("merge-base", "--is-ancestor", baseTip, tip).Run(); err != nil {
		return fmt.Errorf("merge failed: %s is not a fast-forward of %s", mergeBranch, base)
	}
	if err := a.git("update-ref", "-m", "noodle worktree merge: "+mergeBranch+" into "+base, "refs/heads/"+base, tip, baseTip).Run(); err != nil {
		return fmt.Errorf("merge failed: cannot update %s: %w", base, err)
	}
	return nil
}

func (a *App) MergeRemoteBranch(branch string) error {
	branch = strings.TrimSpace(branch)
	if branch == "" {
		return fmt.Errorf("remote branch not set")
	}

	base := a.integrationBranch()
	if err := a.acquireMergeLock(); err != nil {
		return err
	}
	defer a.releaseMergeLock()

	current, _ := a.gitOutput("branch", "--show-current")
	if current != base {
		return fmt.Errorf("not on %s branch (on '%s'). Run: git checkout %s", base, current, base)
	}
	if err := a.assertRootClean(); err != nil {
		return err
	}

	a.info(fmt.Sprintf("Fetching remote branch %s...", branch))
	if err := a.gitRun("fetch", "origin", branch); err != nil {
		return fmt.Errorf("fetch remote branch %s: %w", branch, err)
	}

	mergeRef := "origin/" + branch
	a.info(fmt.Sprintf("Merging %s into %s...", mergeRef, base))
	if err := a.gitRun("merge", mergeRef); err != nil {
		if a.hasMergeConflicts(a.Root) {
			return &MergeConflictError{Branch: mergeRef, Err: err}
		}
		return fmt.Errorf("merge remote branch %s: %w", branch, err)
	}

	a.cleanRemote(branch)

	a.installDeps(a.Root)
	a.printf("\nDone. %s merged into %s.\n", mergeRef, base)
	return nil
}
