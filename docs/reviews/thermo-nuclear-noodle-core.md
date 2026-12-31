# Thermo-nuclear code quality review: noodle-core (PR #4)

Scope: `feat/noodle-core` at `26917c0` (10 commits on `main` `6914111`). Reviewed our code only: Go additions and edits under `noodle/` (podman dispatcher, host guard, `loop/gate.go`, `loop/defaults.go`), `layers/2-agents/noodle-run.mjs`, `layers/2-agents/noodle-gate.mjs`, `ledger.mjs`, `prove.sh`, `Makefile`. Vendored upstream noodle is out of scope except our edits.

Verdict at `26917c0`: not approved. Two high findings in our Go code (one budget-accounting bug, one fail-open gate) and one piece of dead spaghetti. All three are fixed below. One high behavioral regression from deleting `orchestrate.mjs` is left as a follow-up because restoring it is a feature migration, not a structural cleanup.

No file of ours crosses 1000 lines (largest new file: `noodle/dispatcher/podman_dispatcher.go`, 428 lines; `noodle-run.mjs`, 369 lines).

## Findings

| # | Severity | Where | Problem | Remedy | Status |
|---|----------|-------|---------|--------|--------|
| 1 | high | `noodle/dispatcher/podman_dispatcher.go:90` | `ledgerReserveResponse.ReservationID` reads JSON key `reservationId`, but `ledger.mjs reserveBudget` returns `id`. The id is always empty, so `finalizeBudget` returns early: the real cost is never written to the ledger and the reservation stays until its 30 min TTL. Budget accounting for loop-dispatched sessions is wrong, and reservations pile up against the cap. Probe at 26917c0: successful dispatch left `reservations left=1 ledger=` (empty). | Read `id`. Add a test that a finished session releases its reservation and records the cost. | fixed in `22b06f9` |
| 2 | high | `noodle/loop/gate.go:42-50` | The pre-merge gate fails open twice: `SF_DISABLE_GATES=1` skips it, and a missing `noodle-gate.mjs` returns nil, so the merge proceeds unchecked. The design says gates run before any merge. | Missing script is an error; delete the disable switch. Test added. | fixed in `1ca176c` |
| 3 | medium (trivial) | `noodle/loop/defaults.go:30-47,57` | The upstream host `ProcessDispatcher` is still constructed and never used, kept alive by `if ... && false { _ = local }`. Dead spaghetti in the wiring that is supposed to forbid host execution. | Delete both. | fixed in `be53ace` |
| 4 | high (behavior) | `layers/2-agents/noodle-run.mjs:333-369` | Deleting `orchestrate.mjs` dropped behavior the design promised to preserve: the lead writing the plan from SPEC (`--plan` without `--plan-file`, auto-plan on `run`/`demo`), the acceptance follow-up rounds (`--acceptance-rounds`, `--apply`), the lead LLM brief, worker retries, `--branch-prefix`, and the out-dir lock. `--plan` and `--acceptance-rounds` are now silently ignored. `layers/2-agents/README.md` still documents lead planning and branch-per-ticket. | Restore these as a separate migration unit, ideally driven by the noodle loop rather than re-growing `noodle-run.mjs`; until then, document the removed flags. | follow-up |
| 5 | medium | `layers/2-agents/noodle-run.mjs:184-205`, `noodle/cmd_worktree.go:99` | Two orchestration paths. The factory driver runs the worker with its own `podman run` and merges with `noodle worktree merge`, which never calls `loop/gate.go`. So `PodmanDispatcher` (budget pre-spawn gate) and the Go merge hook are exercised only by unit tests; the driver relies on `run-agent.mjs` reserving budget and on calling `runGates` itself before the merge. The core is noodle in name, while Layer 2 orchestration still lives in Node. | Code judo: make the noodle loop the single dispatcher and put the gate where every merge passes (the worktree merge command), then delete the parallel Node path. | follow-up |
| 6 | medium | `noodle/dispatcher/podman_dispatcher.go:264-269` | `podmanSession.events` is never written; the sink is unused, so loop/UI feeds see no session events from podman sessions. Completion still works through `Done()`. | Forward parsed output to `cfg.Sink` or drop the channel. | follow-up |
| 7 | low | `layers/2-agents/noodle-gate.mjs:14`, `noodle-run.mjs:21` | `redactSecrets` is duplicated. | Export one copy. | follow-up |
| 8 | low | `noodle/loop/gate.go:54` | Gate command goes through `sh -c` with interpolated paths. Fine for trusted local paths, brittle with quotes or spaces. | Run `node` with an argv slice. | follow-up |
| 9 | low | `noodle/dispatcher/host_forbidden.go:28` | `allowHostProcess()` only gates fallback to the `process` runtime, which itself always refuses. The escape hatch is inert; upstream tests set it. | Remove once upstream fallback tests no longer need it. | follow-up |

## Verification of fixes

See the final report for fresh-clone `make check`, `make prove-1..7` and gitleaks output.
