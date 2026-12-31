# Noodle-Core Software Factory Design

Date: 2026-12-31
Upstream core: `poteto/noodle` @ `82d2921c52370f23f29086de81ccfb600939c037` (MIT License, Copyright (c) 2026 Lauren Tan)

## 1. Goal & Redesign From First Principles

Replace the custom Node batch orchestrator (`layers/2-agents/orchestrate.mjs`) with `poteto/noodle` as the Layer 2 orchestration core while preserving **every trust guarantee** of our 7-layer Software Factory:
1. **Zero host agent execution**: agents NEVER run on the host with `--dangerously-skip-permissions`. Every noodle session (lead/schedule, worker/cook, reviewer) executes inside rootless Podman (`localhost/sf-agent:local`, network `sf`, `--userns keep-id`, access-token-only `secrets/` via `sync-auth.sh`).
2. **Read-only lead/scheduler**: `schedule` / `lead` / `review` roles mount the repository read-only (`:ro,Z`).
3. **Hard atomic budget enforcement**: before any session spawns, noodle's dispatcher reserves budget against our Lean-verified atomic ledger (`layers/2-agents/ledger.mjs`, `evidence/ledger.jsonl`) and passes `--max-budget-usd` to Claude sessions. Exceeding the cap refuses dispatch before container creation.
4. **Deterministic merge gates (Layers 4–7)**: noodle's LLM `quality` skill is never the sole merge gate. Before any worktree merges, noodle executes `layers/2-agents/noodle-gate.mjs` enforcing:
   - Diff-line cap (`caps.mjs`, `--max-diff-lines`)
   - Layer 4 Codebase checks (`tsc strict`, `oxlint`, `dependency-cruiser`, React Compiler, `vite build`)
   - Layer 5 Cleanup checks (`ast-grep`, `knip`)
   - Layer 6 Proof checks (Playwright Chromium behavior + `.webm` video)
   - Optional Blind Diff Reviewer (`review.mjs`, fresh read-only container, fail-closed `PASS`/`FAIL`)
   - Optional SPEC acceptance coverage (`acceptance.mjs`)
   If any gate fails, merge is blocked and the ticket/stage is parked (`parked/<id>/NOTES.md` + `questions.md`).
5. **Formal verification (Layer 7)**: `TicketLifecycle.tla` models noodle's Order/Stage lifecycle with invariants `BudgetNeverExceeded`, `LeadNeverWrites`, `NoHostExecution`, `DispatchRequiresOrder`, `MergeRequiresGates`, and `NoOrderMergedTwice`. Lean 4 (`Budget.lean`) stays linked to `ledger.mjs`.

## 2. Two Competing Shapes (Architect)

### Shape A: External Sidecar Wrapper around unmodified noodle
- Run unmodified `noodle` with a shell command template (`buildCustomRuntimeCmd`) and post-hoc git hooks.
- **Why rejected**: unmodified `loop/defaults.go` still registers host `process` runtime and `dispatcher/factory.go` silently falls back to `process` on any runtime error; `BudgetCap` is never enforced before spawn; merge hooks cannot reliably intercept noodle's internal worktree rebase/merge path. Multiple owners for budget and runtime policy.

### Shape B: Vendored `noodle/` with first-class `PodmanDispatcher` + `GateRunner` (Chosen)
- Vendor `poteto/noodle` at `noodle/` (MIT license + `UPSTREAM.md` recording SHA `82d2921` and all our modifications).
- **Single owner per concern**:
  - `noodle/dispatcher/podman_dispatcher.go`: owns container isolation, read-only lead mounting, `sync-auth.sh` access-token copy, `ledger.mjs` reserve/commit/release, and `--max-budget-usd`.
  - `noodle/dispatcher/host_forbidden.go`: replaces host `process` runtime by default (fail-closed error unless `SF_ALLOW_HOST_PROCESS=1` in upstream unit tests). Eliminates silent host fallback in `factory.go`.
  - `noodle/loop/gate.go` + `layers/2-agents/noodle-gate.mjs`: owns pre-merge deterministic verification (diff-cap, Layers 4–6, blind review, SPEC acceptance, parking).
  - `layers/2-agents/{ledger,caps,review,acceptance,plan,digest,lander}.mjs`: cohesive factory policy & gate modules shared by noodle and `Makefile`.
- **Clean migration**: migrate `Makefile`, `check-2`, `prove-2`, `demo-2`, and `README.md` to noodle, then delete legacy `layers/2-agents/orchestrate.mjs`.

## 3. Mapping PR #1 Features to Noodle Core

| Feature (PR #1) | Role in Noodle-Core Factory |
|---|---|
| `caps.mjs` (`--max-diff-lines`, `--stop-at`, `--max-minutes`, `parkTicket`) | Enforced by `noodle-gate.mjs` (diff cap + parking) and `noodle-run.mjs` (shift stop-time cutoff). |
| `review.mjs` (blind diff reviewer) | Invoked by `noodle-gate.mjs` as optional strict `PASS`/`FAIL` read-only review gate. |
| Branch-per-ticket (`--branch-prefix`) | Native noodle linked worktrees (`noodle/worktree`) + `commitOnBranch` for throwaway/night branches. |
| `digest.mjs` (≤25-line morning digest) | Reads noodle `.noodle/` state + `evidence/ledger.jsonl` -> `morning-digest.md` + JSON. |
| `lander.mjs` (batch-of-3 bisect) | Kept for batch landing verified ticket branches into target branch. |
| `plan.mjs` + `acceptance.mjs` | Validates lead/scheduler plans and SPEC acceptance coverage. |
| `orchestrate.mjs` (legacy Node loop) | **Deleted** after all callers (`Makefile`, `check-2`, `prove-2`, `demo-2`) migrate to noodle. |

## 4. Upstream Bug Investigated
`worktree/worktree_integration_prune_test.go:TestIntegrationBranchAutoDiscovery` fails on modern Git because `git remote add origin <bare> && git fetch origin` does not create `refs/remotes/origin/HEAD` without `git remote set-head origin -a`. Fixed in our vendored copy and documented in `noodle/UPSTREAM.md`.

## 5. Verifiable Delivery Units
1. `docs/noodle-core-design.md` (this doc).
2. Vendor `noodle/` (`82d2921`, MIT LICENSE + `UPSTREAM.md`) + fix `TestIntegrationBranchAutoDiscovery` + build `bin/noodle` with Go 1.25.
3. Add `PodmanDispatcher`, fail-closed `HostProcessForbiddenDispatcher`, and atomic `ledger.mjs` pre-spawn budget gate + Go unit tests.
4. Add `noodle/loop/gate.go` pre-merge deterministic gate hook + `layers/2-agents/noodle-gate.mjs` + `layers/2-agents/noodle-run.mjs`.
5. Migrate `Makefile`, `check-2`, `prove-2` (new mutants: host-run refused, budget exceeded refused, gate failure blocks merge), `demo-2`, `README.md`, and delete legacy `layers/2-agents/orchestrate.mjs`.
6. Update Layer 7 TLA+ model (`TicketLifecycle.tla` + `prove-7` mutants) for noodle's Order/Stage lifecycle.
7. Fresh-clone `make check` + `prove-1..7` + live e2e demo ticket (≤$3) + `gitleaks` + PR against `main`.
