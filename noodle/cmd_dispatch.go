package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"

	"github.com/poteto/noodle/dispatcher"
	"github.com/spf13/cobra"
)

// newDispatchCmd runs one agent session through PodmanDispatcher, the single
// owner of container isolation, read-only lead mounts and the atomic ledger
// reservation before spawn. The factory driver calls this instead of podman.
func newDispatchCmd(_ *App) *cobra.Command {
	var role, provider, model, worktreePath, prompt, promptFile, name, runtimeDir string
	var budget float64
	cmd := &cobra.Command{
		Use:   "dispatch",
		Short: "Run one agent session in rootless Podman via PodmanDispatcher",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if promptFile != "" {
				b, err := os.ReadFile(promptFile)
				if err != nil {
					return err
				}
				prompt = string(b)
			}
			if strings.TrimSpace(prompt) == "" {
				return fmt.Errorf("--prompt or --prompt-file is required")
			}
			if strings.TrimSpace(worktreePath) == "" {
				return fmt.Errorf("--worktree is required")
			}
			abs, err := filepath.Abs(worktreePath)
			if err != nil {
				return err
			}
			tmpRuntime := false
			if runtimeDir == "" {
				runtimeDir, err = os.MkdirTemp("", "sf-noodle-dispatch-")
				if err != nil {
					return err
				}
				tmpRuntime = true
			}
			taskKey := "execute"
			if role == "lead" {
				taskKey = "lead"
			} else if role != "worker" {
				return fmt.Errorf("--role must be lead or worker, got %q", role)
			}
			if name == "" {
				name = role
			}
			d := dispatcher.NewPodmanDispatcher(dispatcher.PodmanDispatcherConfig{ProjectDir: abs, RuntimeDir: runtimeDir})
			// Node sends SIGTERM on timeout; cancel the session so the dispatcher
			// removes the container, deletes staged auth and settles the ledger.
			ctx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt, syscall.SIGTERM)
			defer stop()
			sess, err := d.Dispatch(ctx, dispatcher.DispatchRequest{
				Name:         name,
				Prompt:       prompt,
				Provider:     provider,
				Model:        model,
				WorktreePath: abs,
				BudgetCap:    budget,
				TaskKey:      taskKey,
				Runtime:      "podman",
			})
			if err != nil {
				return err
			}
			<-sess.Done()
			raw, rawErr := os.ReadFile(filepath.Join(runtimeDir, "sessions", sess.ID(), "raw.ndjson"))
			if keep := strings.TrimSpace(os.Getenv("SF_AGENT_RAW_LOG")); keep != "" && strings.ToLower(strings.TrimSpace(provider)) == "codex" {
				if rawErr != nil {
					fmt.Fprintf(os.Stderr, "raw log: cannot read Codex output: %v\n", rawErr)
				} else if err := os.MkdirAll(filepath.Dir(keep), 0o755); err != nil {
					fmt.Fprintf(os.Stderr, "raw log: cannot create dir: %v\n", err)
				} else if err := os.WriteFile(keep, []byte(redactRawSecrets(string(raw))), 0o644); err != nil {
					fmt.Fprintf(os.Stderr, "raw log: cannot write %s: %v\n", keep, err)
				}
			}
			if tmpRuntime {
				defer os.RemoveAll(runtimeDir)
			}
			fmt.Fprint(cmd.OutOrStdout(), extractAgentText(string(raw)))
			out := sess.Outcome()
			if out.ExitCode != 0 {
				return fmt.Errorf("agent session failed (exit %d): %s", out.ExitCode, out.Reason)
			}
			if string(out.Status) == "failed" {
				return fmt.Errorf("agent session failed: %s", out.Reason)
			}
			return nil
		},
	}
	cmd.Flags().StringVar(&role, "role", "worker", "lead (read-only mount) or worker")
	cmd.Flags().StringVar(&provider, "provider", "claude", "claude, codex or grok")
	cmd.Flags().StringVar(&model, "model", "claude-haiku-5-5", "model name")
	cmd.Flags().StringVar(&worktreePath, "worktree", "", "directory mounted at /work")
	cmd.Flags().StringVar(&prompt, "prompt", "", "prompt text")
	cmd.Flags().StringVar(&promptFile, "prompt-file", "", "file with the prompt text")
	cmd.Flags().StringVar(&name, "name", "", "session name (ticket id)")
	cmd.Flags().StringVar(&runtimeDir, "runtime-dir", "", "directory for session logs (default: temp)")
	cmd.Flags().Float64Var(&budget, "budget-usd", 0, "ticket budget cap reserved before spawn")
	return cmd
}

// extractAgentText returns the final assistant text from Claude stream-json
// output or from Codex --json events; for other providers it returns the raw
// output unchanged.
func extractAgentText(raw string) string {
	sawJSON := false
	result := ""
	var texts []string
	var codexTexts []string
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "{") {
			continue
		}
		var obj struct {
			Type    string `json:"type"`
			Result  string `json:"result"`
			Message struct {
				Content []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal([]byte(line), &obj) != nil || obj.Type == "" {
			continue
		}
		sawJSON = true
		if obj.Type == "result" {
			result = obj.Result
		}
		if obj.Type == "assistant" {
			for _, c := range obj.Message.Content {
				if c.Type == "text" {
					texts = append(texts, c.Text)
				}
			}
		}
		if obj.Type == "item.completed" {
			var item struct {
				Item struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"item"`
			}
			if json.Unmarshal([]byte(line), &item) == nil && item.Item.Type == "agent_message" {
				codexTexts = append(codexTexts, item.Item.Text)
			}
		}
	}
	if !sawJSON {
		return raw
	}
	if result == "" && len(codexTexts) > 0 {
		// The last agent message is the final answer.
		result = codexTexts[len(codexTexts)-1]
	}
	if result == "" {
		result = strings.Join(texts, "\n")
	}
	return result + "\n"
}

// redactRawSecrets redacts each NDJSON line. JSON lines are decoded, their
// string values redacted, and re-encoded, so a secret right after an escaped
// newline is still found. Other lines use text redaction.
func redactRawSecrets(text string) string {
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		t := strings.TrimSpace(line)
		if strings.HasPrefix(t, "{") || strings.HasPrefix(t, "[") {
			var v any
			if json.Unmarshal([]byte(t), &v) == nil {
				if b, err := json.Marshal(redactJSONValue(v)); err == nil {
					lines[i] = string(b)
					continue
				}
			}
		}
		lines[i] = redactRawText(line)
	}
	return strings.Join(lines, "\n")
}

func redactJSONValue(v any) any {
	switch x := v.(type) {
	case string:
		return redactRawText(x)
	case []any:
		for i := range x {
			x[i] = redactJSONValue(x[i])
		}
		return x
	case map[string]any:
		for k, y := range x {
			x[k] = redactJSONValue(y)
		}
		return x
	}
	return v
}

func redactRawText(text string) string {
	for _, re := range rawSecretPatterns {
		text = re.re.ReplaceAllString(text, re.repl)
	}
	return text
}

var rawSecretPatterns = []struct {
	re   *regexp.Regexp
	repl string
}{
	{regexp.MustCompile(`(^|[^A-Za-z0-9_\\]|\\[nrt])\d{8,11}:[A-Za-z0-9_-]{30,50}\b`), "${1}[REDACTED]"},
	{regexp.MustCompile(`(^|[^A-Za-z0-9_\\]|\\[nrt])(sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|xai-[A-Za-z0-9_-]{20,})\b`), "${1}[REDACTED]"},
	{regexp.MustCompile(`(?i)(Authorization:\s*Bearer\s+)[^\s"']+`), "${1}[REDACTED]"},
}
