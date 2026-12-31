package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/poteto/noodle/cmdmeta"
	"github.com/poteto/noodle/loop"
	"github.com/poteto/noodle/worktree"
	"github.com/spf13/cobra"
)

type worktreeCommandApp interface {
	Create(name string, opts ...worktree.CreateOpts) error
	Exec(name string, args []string) error
	Merge(name string, opts ...worktree.MergeOpts) error
	Cleanup(name string, opts ...worktree.CleanupOpts) error
	List() error
	Prune() error
}

var newWorktreeCommandApp = func() (worktreeCommandApp, error) {
	app, err := worktree.NewApp()
	if err != nil {
		return nil, err
	}
	app.CmdPrefix = "noodle worktree"
	return app, nil
}

var runWorktreeHook = worktree.RunHook

func newWorktreeCmd(_ *App) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "worktree",
		Short: cmdmeta.Short("worktree"),
	}
	cmd.AddCommand(
		newWorktreeHookCmd(),
		newWorktreeCreateCmd(),
		newWorktreeExecCmd(),
		newWorktreeMergeCmd(),
		newWorktreeCleanupCmd(),
		newWorktreeListCmd(),
		newWorktreePruneCmd(),
	)
	return cmd
}

func newWorktreeHookCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "hook",
		Short: cmdmeta.Short("worktree", "hook"),
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return runWorktreeHook(os.Stdin, os.Stdout)
		},
	}
}

func newWorktreeCreateCmd() *cobra.Command {
	var from string
	cmd := &cobra.Command{
		Use:   "create <name>",
		Short: cmdmeta.Short("worktree", "create"),
		Args:  exactTrimmedArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			wApp, err := newWorktreeCommandApp()
			if err != nil {
				return err
			}
			var opts []worktree.CreateOpts
			if f := strings.TrimSpace(from); f != "" {
				opts = append(opts, worktree.CreateOpts{From: f})
			}
			return wApp.Create(strings.TrimSpace(args[0]), opts...)
		},
	}
	cmd.Flags().StringVar(&from, "from", "", "Branch or commit to base the new worktree on (default: HEAD)")
	return cmd
}

func newWorktreeExecCmd() *cobra.Command {
	return &cobra.Command{
		Use:                "exec <name> <command...>",
		Short:              cmdmeta.Short("worktree", "exec"),
		Args:               cobra.MinimumNArgs(2),
		DisableFlagParsing: true,
		RunE: func(cmd *cobra.Command, args []string) error {
			wApp, err := newWorktreeCommandApp()
			if err != nil {
				return err
			}
			return wApp.Exec(strings.TrimSpace(args[0]), args[1:])
		},
	}
}

func newWorktreeMergeCmd() *cobra.Command {
	var into string
	cmd := &cobra.Command{
		Use:   "merge <name>",
		Short: cmdmeta.Short("worktree", "merge"),
		Args:  exactTrimmedArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			// Every CLI merge passes the deterministic pre-merge gate first; a
			// failing or missing gate blocks the merge (fail closed).
			if err := runPreMergeGate(cmd.Context(), strings.TrimSpace(args[0])); err != nil {
				return err
			}
			wApp, err := newWorktreeCommandApp()
			if err != nil {
				return err
			}
			var opts []worktree.MergeOpts
			if i := strings.TrimSpace(into); i != "" {
				opts = append(opts, worktree.MergeOpts{Into: i})
			}
			return wApp.Merge(strings.TrimSpace(args[0]), opts...)
		},
	}
	cmd.Flags().StringVar(&into, "into", "", "Target branch to merge into (default: integration branch)")
	return cmd
}

func newWorktreeCleanupCmd() *cobra.Command {
	var force bool
	cmd := &cobra.Command{
		Use:   "cleanup <name>",
		Short: cmdmeta.Short("worktree", "cleanup"),
		Args:  exactTrimmedArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			wApp, err := newWorktreeCommandApp()
			if err != nil {
				return err
			}
			var opts []worktree.CleanupOpts
			if force {
				opts = append(opts, worktree.CleanupOpts{Force: true})
			}
			return wApp.Cleanup(strings.TrimSpace(args[0]), opts...)
		},
	}
	cmd.Flags().BoolVar(&force, "force", false, "Remove even when unmerged commits exist")
	return cmd
}

func newWorktreeListCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "list",
		Short: cmdmeta.Short("worktree", "list"),
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			wApp, err := newWorktreeCommandApp()
			if err != nil {
				return err
			}
			return wApp.List()
		},
	}
}

func newWorktreePruneCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "prune",
		Short: cmdmeta.Short("worktree", "prune"),
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			wApp, err := newWorktreeCommandApp()
			if err != nil {
				return err
			}
			return wApp.Prune()
		},
	}
}

// exactTrimmedArgs returns a cobra arg validator that requires exactly n
// non-empty (after trimming) arguments.
func exactTrimmedArgs(n int) cobra.PositionalArgs {
	return func(cmd *cobra.Command, args []string) error {
		if len(args) != n {
			return fmt.Errorf("accepts %d arg(s), received %d", n, len(args))
		}
		for _, arg := range args {
			if strings.TrimSpace(arg) == "" {
				return fmt.Errorf("argument must not be empty")
			}
		}
		return nil
	}
}

// preMergeGate is the deterministic gate every "noodle worktree merge" runs.
var preMergeGate loop.GateRunner = loop.NewDefaultGateRunner()

// factoryGateDir finds the factory checkout that owns layers/2-agents/noodle-gate.mjs:
// SF_FACTORY_DIR, else the directory above the noodle binary (bin/noodle).
func factoryGateDir(root string) string {
	if d := strings.TrimSpace(os.Getenv("SF_FACTORY_DIR")); d != "" {
		return d
	}
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		if filepath.Base(dir) == "bin" {
			return filepath.Dir(dir)
		}
	}
	return root
}

func runPreMergeGate(ctx context.Context, name string) error {
	out, err := execGitTopLevel()
	if err != nil {
		return fmt.Errorf("pre-merge gate: not inside a git repository: %w", err)
	}
	root := out
	wtPath := worktree.WorktreePath(root, name)
	if _, real := preMergeGate.(*loop.ShellGateRunner); !real {
		return preMergeGate.Verify(ctx, loop.GateRequest{OrderID: name, WorktreeName: name, WorktreePath: wtPath, ProjectDir: root})
	}
	if _, err := os.Stat(wtPath); err != nil {
		return fmt.Errorf("pre-merge gate: worktree %q not found at %s: %w", name, wtPath, err)
	}
	gate := preMergeGate
	if _, ok := gate.(*loop.ShellGateRunner); ok {
		gate = &loop.ShellGateRunner{Command: strings.TrimSpace(os.Getenv("SF_GATE_CMD"))}
	}
	if sg, ok := gate.(*loop.ShellGateRunner); ok && sg.Command == "" && strings.TrimSpace(os.Getenv("SF_GATE_CMD")) == "" {
		script := filepath.Join(factoryGateDir(root), "layers", "2-agents", "noodle-gate.mjs")
		if _, err := os.Stat(script); err != nil {
			return fmt.Errorf("deterministic gate script missing at %s: %w", script, err)
		}
		gate = &loop.ShellGateRunner{Command: fmt.Sprintf("node %q --repo %q --worktree %q --ticket %q --out %q",
			script, root, wtPath, name, filepath.Join(root, "evidence", "noodle-merge-gate"))}
	}
	if err := gate.Verify(ctx, loop.GateRequest{
		OrderID:      name,
		WorktreeName: name,
		WorktreePath: wtPath,
		ProjectDir:   root,
		RuntimeDir:   filepath.Join(root, "evidence", "noodle-merge-gate"),
	}); err != nil {
		return fmt.Errorf("merge of %s blocked: %w", name, err)
	}
	return nil
}

func execGitTopLevel() (string, error) {
	out, err := exec.Command("git", "rev-parse", "--show-toplevel").Output()
	return strings.TrimSpace(string(out)), err
}
