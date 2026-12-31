package loop

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// GateRequest describes a completed cook worktree that must pass deterministic
// factory gates (diff-cap, Layers 4-6, optional blind review / SPEC acceptance)
// before noodle merges it.
type GateRequest struct {
	OrderID      string
	StageIndex   int
	WorktreeName string
	WorktreePath string
	ProjectDir   string
	RuntimeDir   string
}

// GateRunner verifies a cook's worktree before merge. Returning a non-nil error
// blocks the merge and marks the stage failed.
type GateRunner interface {
	Verify(ctx context.Context, req GateRequest) error
}

// ShellGateRunner invokes SF_GATE_CMD or <ProjectDir>/layers/2-agents/noodle-gate.mjs.
type ShellGateRunner struct {
	Command string
}

func NewDefaultGateRunner() GateRunner {
	return &ShellGateRunner{
		Command: strings.TrimSpace(os.Getenv("SF_GATE_CMD")),
	}
}

func (g *ShellGateRunner) Verify(ctx context.Context, req GateRequest) error {
	cmdStr := strings.TrimSpace(g.Command)
	if cmdStr == "" {
		gateScript := filepath.Join(req.ProjectDir, "layers", "2-agents", "noodle-gate.mjs")
		if _, err := os.Stat(gateScript); err != nil {
			return fmt.Errorf("deterministic gate script missing at %s: %w", gateScript, err)
		}
		cmdStr = fmt.Sprintf("node %q --repo %q --worktree %q --ticket %q --out %q",
			gateScript, req.ProjectDir, req.WorktreePath, req.OrderID, filepath.Join(req.RuntimeDir, "gates"))
	}
	cmd := exec.CommandContext(ctx, "sh", "-c", cmdStr)
	cmd.Dir = req.ProjectDir
	cmd.Env = append(os.Environ(),
		"SF_ORDER_ID="+req.OrderID,
		"SF_WORKTREE_NAME="+req.WorktreeName,
		"SF_WORKTREE_PATH="+req.WorktreePath,
		"SF_PROJECT_DIR="+req.ProjectDir,
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if len(msg) > 800 {
			msg = msg[len(msg)-800:]
		}
		return fmt.Errorf("deterministic gate failed for %s: %w: %s", req.OrderID, err, msg)
	}
	return nil
}
