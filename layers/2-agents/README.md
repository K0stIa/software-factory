# Layer 2: Agents

Status: built.

## Architecture

- **Lead (`sf-lead-*`):** runs in `localhost/sf-agent:local` with the repository mounted read-only (`:ro,Z`). It splits tickets, dispatches workers, and verifies results. Any write attempt to `/work` fails with `Read-only file system`.
- **Workers (`sf-worker-*`):** each ticket gets its own fresh container on an isolated copy of the repository.
- **Ticket queue (`layers/2-agents/tickets/*.json`):** structured JSON with `id`, `outcome`, `constraints`, `verify` commands, `budgetUsd`, `cli`, and `model`.
- **Budget ledger (`evidence/ledger.jsonl`):** hard cap ($100 default, `SF_BUDGET_USD`). The lead refuses to dispatch new work once the cap is reached.
- **Gates:** before marking a ticket `done`, the lead runs Layer 4 (codebase), Layer 5 (cleanup), and Layer 6 (Playwright video proof) against the worker's copy. Any failing gate rejects the ticket.

## Commands

- `make check-2` — deterministic verification of read-only lead, budget check, isolated worker container, and gates 4/5/6.
- `make prove-2` — proves clean head passes, a worker breaking Layer 4 is rejected by the lead, and an over-budget ledger is refused.
- `make demo-2` — runs ticket `001-counter-reset` end-to-end with a real model (`claude-haiku-5-5`), writing diff, gate results, and Playwright video to `evidence/layer2-demo/`.

## Lead planning (default for live runs)

Without `--queue` or `--ticket`, a live run (`--mode run`) starts with the lead plan step:

1. The lead derives the spec acceptance checklist from `SPEC.md` (or `AGENTS.md`) once; the same `acceptance.json` is reused for planning coverage and final acceptance.
2. The read-only lead reads `SPEC.md`, `AGENTS.md` and `spec/` and returns the ticket DAG as JSON. Each ticket may list `covers`: acceptance item ids it delivers.
3. The orchestrator validates the plan before any worker runs: ticket schema, unique ids, known dependencies, acyclic DAG, budget sum within the remaining cap, and coverage of every acceptance item. An invalid plan goes back to the lead with the errors, at most 2 replans, then `PLAN REFUSED`.
4. Valid tickets are written to `<out>/plan/` (and to `--plan-dir <dir>` in the target repo, committed with `--commit`).

`--plan` stops after planning. `--plan-file <json>` validates a plan file without calling the lead. An explicit `--queue <dir>` keeps an operator-written queue.

## Night-shift caps, blind review, digest, and Lander

- **Caps & shift stop-time (`caps.mjs`)**: `--max-diff-lines <N>` (or `ticket.maxDiffLines`) rejects oversized diffs before merge; `--stop-at HH:MM` and `--max-minutes <N>` halt new dispatches at the shift boundary and park remaining tickets cleanly.
- **Stop-and-keep-files parking**: rejected, timed-out, or cutoff tickets write `parked/<id>/NOTES.md`, `worker.diff`, `worker.log`, and append a one-line decision prompt to `questions.md` while independent queued tickets keep running.
- **Blind diff reviewer (`review.mjs`)**: `--review` (`--review-rounds 2`, `--review-cli`, `--review-model`) runs a fresh read-only container that sees only the ticket contract and unified diff (never worker logs) and parses an exact fail-closed `PASS` or `FAIL` verdict.
- **Branch-per-ticket**: `--apply --branch-prefix night/` commits each verified ticket onto its own local branch (`night/<id>`) and restores the base branch untouched.
- **Morning digest (`digest.mjs`)**: auto-generated at queue end as `morning-digest.md` (<=25 lines, ready items sorted largest diff first, per-ticket cost in cents, parked decisions) and `morning-digest.json`.
- **Lander batch-of-3 bisect (`lander.mjs`)**: single-writer batch verifier that tests up to 3 verified branches together and binary-splits on red so only the broken branch is sent back while good branches land.
