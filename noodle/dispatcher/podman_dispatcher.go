package dispatcher

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/poteto/noodle/internal/stringx"
	"github.com/poteto/noodle/skill"
)

// PodmanDispatcherConfig configures rootless Podman execution for noodle sessions.
type PodmanDispatcherConfig struct {
	ProjectDir             string
	RuntimeDir             string
	FactoryDir             string
	Image                  string
	Network                string
	SecretsDir             string
	LedgerPath             string
	BudgetUSD              float64 // <=0 uses SF_BUDGET_USD or ledger default
	DefaultTicketBudgetUSD float64 // defaults to 0.50
	SkillResolver          skill.Resolver
	Sink                   SessionEventSink
	// CommandRunner is injectable for unit tests; defaults to exec.CommandContext.
	CommandRunner func(ctx context.Context, name string, args ...string) *exec.Cmd
}

// PodmanDispatcher runs every noodle session inside localhost/sf-agent:local
// on network sf, enforcing read-only mounts for lead/schedule roles, access-token-only
// auth copies, and pre-spawn atomic budget reservation via layers/2-agents/ledger.mjs.
type PodmanDispatcher struct {
	cfg PodmanDispatcherConfig
}

func NewPodmanDispatcher(cfg PodmanDispatcherConfig) *PodmanDispatcher {
	if strings.TrimSpace(cfg.FactoryDir) == "" {
		if envDir := strings.TrimSpace(os.Getenv("SF_FACTORY_DIR")); envDir != "" {
			cfg.FactoryDir = envDir
		} else {
			cfg.FactoryDir = cfg.ProjectDir
		}
	}
	if strings.TrimSpace(cfg.Image) == "" {
		cfg.Image = "localhost/sf-agent:local"
	}
	if strings.TrimSpace(cfg.Network) == "" {
		cfg.Network = "sf"
	}
	if strings.TrimSpace(cfg.SecretsDir) == "" {
		cfg.SecretsDir = filepath.Join(cfg.FactoryDir, "secrets")
	}
	if strings.TrimSpace(cfg.LedgerPath) == "" {
		if envLedger := strings.TrimSpace(os.Getenv("SF_LEDGER")); envLedger != "" {
			cfg.LedgerPath = envLedger
		} else {
			cfg.LedgerPath = filepath.Join(cfg.FactoryDir, "evidence", "ledger.jsonl")
		}
	}
	if cfg.DefaultTicketBudgetUSD <= 0 {
		cfg.DefaultTicketBudgetUSD = 0.50
	}
	if cfg.CommandRunner == nil {
		cfg.CommandRunner = exec.CommandContext
	}
	return &PodmanDispatcher{cfg: cfg}
}

// IsReadOnlyRole returns true for lead, scheduler, planner, and blind review sessions
// which must never write to the target repository.
func IsReadOnlyRole(req DispatchRequest) bool {
	key := stringx.Normalize(req.TaskKey)
	switch key {
	case "schedule", "lead", "plan", "review", "quality":
		return true
	}
	return req.AllowPrimaryCheckout
}

type ledgerReserveResponse struct {
	OK            bool    `json:"ok"`
	ReservationID string  `json:"id"`
	SpentUsd      float64 `json:"spentUsd"`
	BudgetUsd     float64 `json:"budgetUsd"`
	Reason        string  `json:"reason"`
}

func (d *PodmanDispatcher) reserveBudget(ctx context.Context, req DispatchRequest, capUSD float64) (string, error) {
	ledgerScript := filepath.Join(d.cfg.FactoryDir, "layers", "2-agents", "ledger.mjs")
	if _, err := os.Stat(ledgerScript); err != nil {
		return "", fmt.Errorf("ledger script missing at %s: %w", ledgerScript, err)
	}
	// A fork run pre-reserves every fork atomically; the session claims its own
	// reservation instead of reserving again.
	if claim := strings.TrimSpace(os.Getenv("SF_FORK_RESERVATION")); claim != "" {
		out, err := exec.CommandContext(ctx, "node", ledgerScript, "--ledger", d.cfg.LedgerPath, "--claim", claim).CombinedOutput()
		var claimed ledgerReserveResponse
		_ = json.Unmarshal(bytes.TrimSpace(out), &claimed)
		if err != nil || !claimed.OK {
			reason := strings.TrimSpace(claimed.Reason)
			if reason == "" {
				reason = strings.TrimSpace(string(out))
			}
			return "", fmt.Errorf("%w: %s", ErrBudgetExceeded, reason)
		}
		return claim, nil
	}
	args := []string{
		ledgerScript,
		"--ledger", d.cfg.LedgerPath,
		"--est-usd", fmt.Sprintf("%.4f", capUSD),
		"--ticket", req.Name,
		"--cli", stringx.Normalize(req.Provider),
		"--model", req.Model,
		"--reserve",
	}
	if d.cfg.BudgetUSD > 0 {
		args = append(args, "--budget-usd", fmt.Sprintf("%.4f", d.cfg.BudgetUSD))
	} else if envCap := strings.TrimSpace(os.Getenv("SF_BUDGET_USD")); envCap != "" {
		args = append(args, "--budget-usd", envCap)
	}
	cmd := exec.CommandContext(ctx, "node", args...)
	out, err := cmd.CombinedOutput()
	var parsed ledgerReserveResponse
	_ = json.Unmarshal(bytes.TrimSpace(out), &parsed)
	if err != nil || !parsed.OK {
		reason := strings.TrimSpace(parsed.Reason)
		if reason == "" {
			reason = strings.TrimSpace(string(out))
		}
		return "", fmt.Errorf("%w: %s", ErrBudgetExceeded, reason)
	}
	return parsed.ReservationID, nil
}

func (d *PodmanDispatcher) finalizeBudget(reservationID string, req DispatchRequest, cost sessionCost, exitCode int) {
	if reservationID == "" {
		return
	}
	ledgerScript := filepath.Join(d.cfg.FactoryDir, "layers", "2-agents", "ledger.mjs")
	if _, err := os.Stat(ledgerScript); err != nil {
		return
	}
	args := []string{
		ledgerScript,
		"--ledger", d.cfg.LedgerPath,
		"--record",
		"--reservation-id", reservationID,
		"--est-usd", fmt.Sprintf("%.6f", cost.USD),
		"--tokens", fmt.Sprintf("%d", cost.Tokens),
		"--ticket", req.Name,
		"--cli", stringx.Normalize(req.Provider),
		"--model", req.Model,
		"--role", stringx.Normalize(req.TaskKey),
		"--exit-code", fmt.Sprintf("%d", exitCode),
	}
	if cost.Estimated {
		args = append(args, "--estimated")
	}
	_ = exec.Command("node", args...).Run()
}

func (d *PodmanDispatcher) stageAuth(sessionDir, provider string) ([]string, string, error) {
	authRoot := filepath.Join(sessionDir, "auth")
	if err := os.MkdirAll(authRoot, 0o700); err != nil {
		return nil, "", err
	}
	var mounts []string
	switch stringx.Normalize(provider) {
	case "claude", "":
		src := filepath.Join(d.cfg.SecretsDir, "claude", ".credentials.json")
		if data, err := os.ReadFile(src); err == nil {
			dstDir := filepath.Join(authRoot, ".claude")
			if err := os.MkdirAll(dstDir, 0o700); err != nil {
				return nil, authRoot, err
			}
			if err := os.WriteFile(filepath.Join(dstDir, ".credentials.json"), data, 0o600); err != nil {
				return nil, authRoot, err
			}
			mounts = append(mounts, "-v", dstDir+":/home/node/.claude:Z")
		}
	case "codex":
		src := filepath.Join(d.cfg.SecretsDir, "codex", "auth.json")
		if data, err := os.ReadFile(src); err == nil {
			dstDir := filepath.Join(authRoot, ".codex")
			if err := os.MkdirAll(dstDir, 0o700); err != nil {
				return nil, authRoot, err
			}
			if err := os.WriteFile(filepath.Join(dstDir, "auth.json"), data, 0o600); err != nil {
				return nil, authRoot, err
			}
			mounts = append(mounts, "-v", dstDir+":/home/node/.codex:Z")
		}
	case "grok":
		src := filepath.Join(d.cfg.SecretsDir, "grok", "auth.json")
		if data, err := os.ReadFile(src); err == nil {
			dstDir := filepath.Join(authRoot, ".grok")
			if err := os.MkdirAll(dstDir, 0o700); err != nil {
				return nil, authRoot, err
			}
			if err := os.WriteFile(filepath.Join(dstDir, "auth.json"), data, 0o600); err != nil {
				return nil, authRoot, err
			}
			mounts = append(mounts, "-v", dstDir+":/home/node/.grok:Z")
		}
	}
	return mounts, authRoot, nil
}

// codexModelForRole picks the Codex model when the request names none:
// gpt-6.2-sol for read-only lead roles and for workers.
func codexModelForRole(req DispatchRequest) string {
	if IsReadOnlyRole(req) {
		return "gpt-6.2-sol"
	}
	return "gpt-6.2-sol"
}

// BuildPodmanArgs builds the exact rootless podman CLI invocation for a session.
func (d *PodmanDispatcher) BuildPodmanArgs(sessionID string, req DispatchRequest, capUSD float64, authMounts []string, systemPrompt, finalPrompt string) []string {
	containerName := "sf-noodle-" + sanitizePodmanName(sessionID)
	workMount := req.WorktreePath + ":/work:Z"
	if IsReadOnlyRole(req) {
		workMount = req.WorktreePath + ":/work:ro,Z"
	}
	args := []string{
		"run", "--rm",
		"--name", containerName,
		"--network", d.cfg.Network,
		"--userns", "keep-id",
		"--user", "1000:1000",
		"-e", "HOME=/home/node",
		"-e", "NOODLE_WORKTREE=/work",
		"-e", "NOODLE_PROVIDER=" + stringx.Normalize(req.Provider),
		"-e", "NOODLE_MODEL=" + req.Model,
		"-v", workMount,
	}
	args = append(args, authMounts...)
	for k, v := range req.EnvVars {
		if strings.TrimSpace(k) != "" {
			args = append(args, "-e", k+"="+v)
		}
	}
	args = append(args, "-w", "/work", d.cfg.Image)

	provider := stringx.Normalize(req.Provider)
	switch provider {
	case "codex":
		// codex-cli 0.179 rejects --full-auto. The container is the sandbox, and the
		// lead's /work mount is read-only, so bypass the inner sandbox (its read-only
		// mode also blocks plain reads such as ls).
		args = append(args, "codex", "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--color", "never",
			"--dangerously-bypass-approvals-and-sandbox")
		model := strings.TrimSpace(req.Model)
		if model == "" {
			model = codexModelForRole(req)
		}
		args = append(args, "-m", model)
		if strings.TrimSpace(systemPrompt) != "" {
			finalPrompt = systemPrompt + "\n\n" + finalPrompt
		}
		args = append(args, "--", finalPrompt)
	case "grok":
		args = append(args, "grok", "-p", finalPrompt)
	default: // claude
		args = append(args, "claude", "-p", "--output-format", "stream-json", "--verbose")
		if !IsReadOnlyRole(req) {
			args = append(args, "--dangerously-skip-permissions")
		} else {
			args = append(args, "--permission-mode", "plan")
		}
		if strings.TrimSpace(req.Model) != "" {
			args = append(args, "--model", req.Model)
		}
		if capUSD > 0 {
			args = append(args, "--max-budget-usd", fmt.Sprintf("%.2f", capUSD))
		}
		if strings.TrimSpace(systemPrompt) != "" {
			args = append(args, "--append-system-prompt", systemPrompt)
		}
		args = append(args, finalPrompt)
	}
	return args
}

func sanitizePodmanName(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	out := b.String()
	if len(out) > 48 {
		out = out[:48]
	}
	if out == "" {
		return "session"
	}
	return out
}

func (d *PodmanDispatcher) Dispatch(ctx context.Context, req DispatchRequest) (Session, error) {
	if stringx.Normalize(req.Runtime) == "process" {
		return nil, fmt.Errorf("%w (requested runtime=%q)", ErrHostProcessForbidden, req.Runtime)
	}
	if err := req.Validate(); err != nil {
		return nil, err
	}
	capUSD := req.BudgetCap
	if capUSD <= 0 {
		capUSD = d.cfg.DefaultTicketBudgetUSD
	}

	// 1. Atomic budget reservation BEFORE container creation.
	reservationID, err := d.reserveBudget(ctx, req, capUSD)
	if err != nil {
		return nil, err
	}

	sessionID := fmt.Sprintf("%s-%d", sanitizePodmanName(req.Name), time.Now().UnixNano())
	sessionDir := filepath.Join(d.cfg.RuntimeDir, "sessions", sessionID)
	if err := os.MkdirAll(sessionDir, 0o755); err != nil {
		d.finalizeBudget(reservationID, req, sessionCost{}, 1)
		return nil, fmt.Errorf("create session dir: %w", err)
	}

	authMounts, authRoot, err := d.stageAuth(sessionDir, req.Provider)
	if err != nil {
		d.finalizeBudget(reservationID, req, sessionCost{}, 1)
		return nil, fmt.Errorf("stage auth: %w", err)
	}
	// Codex cannot log in without its staged auth copy; refuse before a container starts.
	if stringx.Normalize(req.Provider) == "codex" && len(authMounts) == 0 {
		_ = os.RemoveAll(authRoot)
		d.finalizeBudget(reservationID, req, sessionCost{}, 1)
		return nil, fmt.Errorf("%w: codex auth not staged (missing %s)", ErrProviderAuthMissing, filepath.Join(d.cfg.SecretsDir, "codex", "auth.json"))
	}

	systemPrompt := req.SystemPrompt
	finalPrompt := req.Prompt
	if systemPrompt == "" && strings.TrimSpace(req.Skill) != "" {
		if loaded, err := loadSkillBundle(d.cfg.SkillResolver, req.Provider, req.Skill); err == nil {
			systemPrompt, finalPrompt = composePrompts(req.Provider, req.Prompt, buildSessionPreamble(), loaded.SystemPrompt)
		}
	}

	podmanArgs := d.BuildPodmanArgs(sessionID, req, capUSD, authMounts, systemPrompt, finalPrompt)
	cmd := d.cfg.CommandRunner(ctx, "podman", podmanArgs...)
	rawFile, err := os.Create(filepath.Join(sessionDir, "raw.ndjson"))
	if err != nil {
		_ = os.RemoveAll(authRoot)
		d.finalizeBudget(reservationID, req, sessionCost{}, 1)
		return nil, err
	}

	var stdoutBuf bytes.Buffer
	mw := io.MultiWriter(rawFile, &stdoutBuf)
	cmd.Stdout = mw
	cmd.Stderr = mw

	if err := cmd.Start(); err != nil {
		_ = rawFile.Close()
		_ = os.RemoveAll(authRoot)
		d.finalizeBudget(reservationID, req, sessionCost{}, 1)
		return nil, fmt.Errorf("start podman session: %w", err)
	}

	sess := &podmanSession{
		id:            sessionID,
		containerName: "sf-noodle-" + sanitizePodmanName(sessionID),
		cmd:           cmd,
		done:          make(chan struct{}),
		events:        make(chan SessionEvent, 32),
	}

	go func() {
		defer close(sess.done)
		defer close(sess.events)
		defer func() {
			_ = rawFile.Close()
			_ = os.RemoveAll(authRoot)
		}()
		waitErr := cmd.Wait()
		exitCode := 0
		status := StatusCompleted
		reason := ""
		if waitErr != nil {
			status = StatusFailed
			reason = waitErr.Error()
			exitCode = 1
			if ee, ok := waitErr.(*exec.ExitError); ok {
				exitCode = ee.ExitCode()
			}
		}
		cost := extractCost(stdoutBuf.Bytes(), req.Provider, capUSD)
		if ctx.Err() != nil {
			container := "sf-noodle-" + sanitizePodmanName(sessionID)
			_ = exec.Command("podman", "rm", "-f", "-t", "0", container).Run()
			status = StatusFailed
			reason = "agent session canceled: " + ctx.Err().Error()
			exitCode = 1
			// An interrupted agent has no final cost report; charge its reserved cap.
			if cost.USD == 0 {
				cost.USD = capUSD
			}
		}
		d.finalizeBudget(reservationID, req, cost, exitCode)
		sess.mu.Lock()
		sess.totalCost = cost.USD
		sess.outcome = SessionOutcome{
			Status:         status,
			Reason:         reason,
			HasDeliverable: status == StatusCompleted,
			ExitCode:       exitCode,
		}
		sess.mu.Unlock()
	}()

	return sess, nil
}

// sessionCost is what one agent session adds to the ledger.
// Estimated is true when the provider reported tokens only and USD was derived from them.
type sessionCost struct {
	USD       float64
	Tokens    int
	Estimated bool
}

// Codex reports tokens, not USD. Conservative API-equivalent estimate, same rate as
// ledger.mjs estimateUsd: $0.015 per 1k tokens, $0.05 floor. cached_input_tokens is a
// subset of input_tokens and is billed at a tenth of that rate, below the input rate.
// ledger.mjs estimateUsd only sees a token total, so it keeps billing every token at
// the full rate, which never undercounts this estimate.
const (
	codexUSDPer1KTokens       = 0.015
	codexCachedUSDPer1KTokens = 0.0015
	codexMinUSD               = 0.05
)

func extractCost(raw []byte, provider string, capUSD float64) sessionCost {
	if stringx.Normalize(provider) == "codex" {
		return extractCodexCost(raw, capUSD)
	}
	return sessionCost{USD: extractCostUSD(raw)}
}

func extractCodexCost(raw []byte, capUSD float64) sessionCost {
	tokens := 0
	cached := 0
	sawUsage := false
	for _, line := range bytes.Split(raw, []byte("\n")) {
		line = bytes.TrimSpace(line)
		if len(line) == 0 || line[0] != '{' {
			continue
		}
		var obj struct {
			Type  string `json:"type"`
			Usage *struct {
				InputTokens       int `json:"input_tokens"`
				CachedInputTokens int `json:"cached_input_tokens"`
				OutputTokens      int `json:"output_tokens"`
			} `json:"usage"`
		}
		if json.Unmarshal(line, &obj) != nil || obj.Type != "turn.completed" || obj.Usage == nil {
			continue
		}
		sawUsage = true
		tokens += obj.Usage.InputTokens + obj.Usage.OutputTokens
		c := obj.Usage.CachedInputTokens
		if c < 0 {
			c = 0
		}
		if c > obj.Usage.InputTokens {
			c = obj.Usage.InputTokens
		}
		cached += c
	}
	if !sawUsage {
		// No usage report: charge the reserved cap rather than undercount.
		return sessionCost{USD: capUSD, Estimated: true}
	}
	usd := float64(tokens-cached)/1000*codexUSDPer1KTokens + float64(cached)/1000*codexCachedUSDPer1KTokens
	if usd < codexMinUSD {
		usd = codexMinUSD
	}
	return sessionCost{USD: usd, Tokens: tokens, Estimated: true}
}

func extractCostUSD(raw []byte) float64 {
	var total float64
	for _, line := range bytes.Split(raw, []byte("\n")) {
		line = bytes.TrimSpace(line)
		if len(line) == 0 || line[0] != '{' {
			continue
		}
		var obj struct {
			TotalCostUSD float64 `json:"total_cost_usd"`
			CostUSD      float64 `json:"cost_usd"`
		}
		if json.Unmarshal(line, &obj) == nil {
			if obj.TotalCostUSD > total {
				total = obj.TotalCostUSD
			}
			if obj.CostUSD > total {
				total = obj.CostUSD
			}
		}
	}
	return total
}

type podmanSession struct {
	id            string
	containerName string
	cmd           *exec.Cmd
	done          chan struct{}
	events        chan SessionEvent
	mu            sync.Mutex
	outcome       SessionOutcome
	totalCost     float64
}

func (s *podmanSession) ID() string                  { return s.id }
func (s *podmanSession) Events() <-chan SessionEvent { return s.events }
func (s *podmanSession) Done() <-chan struct{}       { return s.done }
func (s *podmanSession) Controller() AgentController { return NoopController() }

func (s *podmanSession) Outcome() SessionOutcome {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.outcome
}

func (s *podmanSession) TotalCost() float64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.totalCost
}

func (s *podmanSession) Terminate() error {
	_ = exec.Command("podman", "stop", "-t", "5", s.containerName).Run()
	return nil
}

func (s *podmanSession) ForceKill() error {
	_ = exec.Command("podman", "kill", s.containerName).Run()
	return nil
}

var _ Dispatcher = (*PodmanDispatcher)(nil)
