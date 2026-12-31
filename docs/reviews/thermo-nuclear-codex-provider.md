# Thermo-nuclear review: PR #6 (feat/codex-provider)

Scope: the PR #6 diff against `main` `0cc7cc4` (10 files, +399/-18), plus the correctness of the Codex cost estimate, auth staging and reservation settlement.

| Severity | Where | Problem | Resolution |
|---|---|---|---|
| High | `layers/2-agents/noodle-gate.mjs:134` | Live blind review (`--review` without `--review-file`) always failed with `runBlindReview requires runPodmanAsync when reviewFile is not provided`, so the gate rejected every ticket. The dead path also started its own container with host `~/.claude` / `~/.codex` mounts and ignored `--provider`. | Fixed in `9a8568c`: the gate dispatches the reviewer through `bin/noodle dispatch --role lead` (read-only `/work`, staged auth, ledger), and `noodle-run` passes `reviewCli`, `reviewModel` and the ledger. `51121c1` keeps the original `blind-review:` log line that `prove-2` matches. |
| Medium | `noodle/dispatcher/podman_dispatcher.go` (`extractCodexCost`), `layers/2-agents/ledger.mjs` | Limitation (c): a Codex worker can record more than its reservation (estimated $0.57 vs $0.50). The reservation is a hold, not a cap: settlement records the real estimate and releases the hold, and the next reservation sees the recorded total. Claude is bounded by `--max-budget-usd`; Codex has no equivalent flag, so one session can overshoot the global budget by the excess of that session. Not a lost or undercounted cost. | Follow-up: stop a Codex session when its streamed usage passes the cap, or document the per-session overshoot. |
| Medium | `layers/2-agents/noodle-run.mjs:127` | `--provider claude` is accepted but does nothing: a ticket with `"cli": "codex"` still runs on Codex. The Layer 2 README says `--provider claude` selects Claude the same way. | Follow-up: add `claude` to `PROVIDER_MODELS` with `owns: (m) => m.startsWith("claude-")`. |
| Low | `layers/2-agents/noodle-gate.mjs` `REVIEW_LEAD_MODELS`, `noodle/dispatcher/podman_dispatcher.go` `codexModelForRole`, `noodle-run.mjs` `PROVIDER_MODELS` | Provider-to-model defaults are repeated in three places. | Follow-up: one table, if a fourth provider appears. |
| Low | `layers/2-agents/noodle-run.mjs` | 1102 lines; it was already 1067 on `main`, and this PR adds 35. | Follow-up: split the forks and planning sections into modules. |
| Low | `layers/2-agents/review.mjs:86-100` | The old live-review container path (own `podman run`, host auth mounts) now has no caller. | Follow-up: delete it together with its `runPodmanAsync` parameters. |

Checked and sound:
- Cost estimate: sums `input_tokens + output_tokens` of every `turn.completed`; `cached_input_tokens` is a subset of `input_tokens` and is not double counted. No usage means the reserved cap is charged. Floor $0.05.
- Auth staging: missing `secrets/codex/auth.json` returns `ErrProviderAuthMissing` before a container starts, removes the staged auth dir and settles the reservation at $0.
- Settlement: every early-return path calls `finalizeBudget`, which records the row and releases the reservation (`--reservation-id`).
- Provider conditionals: the dispatcher already switches on provider; the driver uses a `PROVIDER_MODELS` table. No scattered `if provider ===` growth beyond one Codex branch in `extractCost`.
