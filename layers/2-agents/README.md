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
- Quick iteration: sh layers/2-agents/prove.sh --fast (or make prove-2-fast). Returns a cached PASS if nothing changed since the last passing full run; runs only the head check for docs or layers 0/1/3/7; for every other change, or when there is no merge base with origin/main, runs all checks and mutants.
- Final verification (Dn, before review): always run the default full mode, sh layers/2-agents/prove.sh (make prove-2), which runs every check and mutant.
- Both modes use tmpfs (/dev/shm) for scratch files when at least 128 MiB is free there and scripts can execute from it, otherwise /tmp (SF_PROVE_TMPDIR=/tmp uses disk). If the final scratch directory cannot execute scripts, the proof exits with an error. TMPDIR points to the same scratch directory, which is removed on exit. On the same filesystem, npm dependencies are hard-linked from ~/.cache/sf-prove/npm (SF_PROVE_NO_NPM_CACHE=1 disables this). Go uses its default persistent GOCACHE and GOMODCACHE. Isolated worker copies include tracked and untracked files that Git does not ignore. If a run fails with scratch on /dev/shm, it prints the tmpfs disk usage and the SF_PROVE_TMPDIR=/tmp override.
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

## Noodle core driver (noodle-run.mjs)

`noodle-run.mjs` is the Layer 2 driver on the vendored noodle core. It has one orchestration path:

- Every agent session (read-only lead brief, plan lead, acceptance lead, worker) runs through `bin/noodle dispatch`, which calls `PodmanDispatcher`. That dispatcher owns rootless Podman isolation, the read-only lead mount and the atomic ledger reservation before spawn. The driver never starts an agent container itself; its only direct `podman run` is the read-only lead probe.
- Every `bin/noodle worktree merge` runs the deterministic pre-merge gate (`noodle-gate.mjs`, or `SF_GATE_CMD`) before merging. A failing gate, a missing gate script or a missing worktree blocks the merge.
- One run per out-dir: `<out>/.orchestrate.lock` refuses a second concurrent orchestrator and is released at exit. A lock left by a dead pid is reclaimed.
- Unknown flags exit non-zero with `Unknown argument: <flag>`.

Restored `orchestrate.mjs` behavior:

- `--plan` (without `--plan-file`) makes the read-only lead write the ticket DAG from SPEC; the validator checks it, with at most `--plan-rounds` replans (default 2), then `PLAN REFUSED`. `--plan-file <json>` validates a file. `--plan-dir <dir>` also writes tickets into the repo, committed with `--commit`. `--resume` reuses `<out>/plan.json`. A live run (`--mode run|demo`) without `--queue` or `--ticket` plans first.
- `--acceptance` after a queue checks the repo against the checklist (`--acceptance-checklist`, or derived by the lead from SPEC). With `--apply` (or a live mode) and failed items, up to `--acceptance-rounds` follow-up tickets (`followup-acceptance-<n>.json`, default 2 rounds) are dispatched.
- The lead brief: on live runs the read-only lead writes a worker brief that goes into the worker prompt.
- `--retries <N>`: a live ticket that fails gates is retried up to N more times with the failure in the prompt; it stops early when the same gate fails with the same output.
- `--apply --branch-prefix night/` commits each verified live ticket to its own branch `night/<id>` and leaves the base branch untouched.
## Optional best-of-N forks

Forks are off by default: each ticket runs one worker (`--forks 1`). To try three alternatives for a hard ticket:

```sh
node layers/2-agents/noodle-run.mjs --mode run --ticket path/to/ticket.json --forks 3 --apply
```

A ticket can set `"forks": 3` itself. `ticket.forks` overrides `--forks`, so `"forks": 1` keeps one ticket on a single worker in a forked run. N is a positive integer.

- The driver atomically reserves `ticket.budgetUsd` for every fork before starting any container. If all N reservations do not fit, it refuses the ticket. `ticket.budgetUsd` is per fork. Each live worker run records its cost in the ledger with `fork` (`fork-1`, `fork-2`, …) and `forkRun`.
- All forks receive the same lead brief and start from separate git worktrees of the same repository (isolated copies when the target is not a git repo). Fork 1 takes the obvious approach; later forks are asked for a different approach. Each fork runs the ticket's gates.
- With an explicit `--concurrency C`, at most C workers run at a time. Without it, `--forks N` starts the N forks of one ticket in parallel.
- Winner: discard forks that failed a gate or whose worker exited with an error. Rank the rest by smallest net diff (added minus removed lines), then fastest verification, then lowest cost, then lowest fork number. If `--review` is enabled, the blind reviewer reads the first-ranked fork; if it fails, the next fork is reviewed, up to 2 review rounds. Only a fork that passes review can win.
- Only the winner goes through `bin/noodle worktree merge` (or gets its own branch with `--apply --branch-prefix`). Losing worktrees are cleaned up, and every fork's diff, log, and result remain in `<ticket out>/forks/fork-<n>/`, with the selection in `<ticket out>/forks/selection.json`.
- If no fork wins, the ticket is parked in `<out>/parked/<id>/`.
- Each fork session claims its own pre-made reservation through `bin/noodle dispatch` (`SF_FORK_RESERVATION`), so the ledger records one row per fork with `fork` and `forkRun`. With `--forks 1` (default) the driver takes exactly the single-worker path.
- `--retries` applies to the single-worker path; a forked ticket runs each fork once.

## Codex provider

`--provider codex` (or `SF_PROVIDER=codex`) switches the whole run to Codex; see the root README section "Agent provider: Claude or Codex". `--provider claude` (the default) and `--provider grok` select those providers the same way; any other value is an error. `prove-2` checks the Codex arguments, the refusal when Codex auth is not staged, and that `--provider codex` reaches dispatch for one worker and for `--forks 2`. Use `--review-provider <claude|codex|grok>` (or `SF_REVIEW_PROVIDER`) and `--review-model <model>` (or `SF_REVIEW_MODEL`) to run blind-review passes on a different provider/model than workers.

## Project briefs

Generate a brief for a Project coordinator from any specification:

```sh
bin/factory brief SPEC.md --repo owner/name --base feature/base --scope A
```

The standard policy is in `project/policy.md`. The command prints that policy, then `=== LESSONS ===` with the contents of `docs/LESSONS.md`, followed by `=== SPEC ===` and the unchanged specification. The base must be a feature branch; `main` is rejected.
Run `npm test` for the brief tests and `node layers/2-agents/project/prove-brief.mjs` for its mutants. Both run in `make check`.

## Candidate lessons

bin/factory lessons owner/name#123 prints candidate lessons from trusted ARCH/VERDICT FAIL comments and reviews on that pull request (dry run). --out FILE also writes the draft to a file. --open-pr pushes a lessons/draft-* branch to this software-factory checkout's origin and opens a draft PR, regardless of the current directory. It never merges. A human or the architect moves accepted candidates into docs/LESSONS.md. Verify with node layers/2-agents/project/prove-lessons.mjs.
