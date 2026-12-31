# Software Factory

An isolated build of the 7-layer Software Factory described by Codez (@0xCodez) from Lauren Tan's setup: https://x.com/0xCodez/status/2137946611636490336

Everything runs in rootless Podman on its own network `sf`. Nothing from other services on the host is mounted. Agent credentials live only under `secrets/` (gitignored, access-token copies only, never refresh tokens).

## Architecture

```mermaid
flowchart TD
  S["Layer 3: Signals<br/>file inbox + HTTP /signal<br/>decision-only digest"] --> L
  I["Layer 1: Intent<br/>AGENTS.md + pstack skills"] --> L
  L["Layer 2: Lead Agent<br/>sf-lead container (repo :ro)<br/>plans ticket DAG from SPEC.md,<br/>validates coverage & budget, checks gates"] --> W["Layer 2: Worker Agent<br/>fresh sf-worker container<br/>isolated repo copy<br/>optional --forks N, default 1"]
  W --> G4["Layer 4: Codebase<br/>tsc strict, oxlint, dep-cruiser, React Compiler"]
  G4 --> G5["Layer 5: Cleanup<br/>ast-grep, knip"]
  G5 --> G6["Layer 6: Proof<br/>Playwright Chromium .webm + break-it agent"]
  G6 -->|all pass| D["Lead marks ticket DONE"]
  G6 -->|any fail| R["Lead REJECTS ticket"]
  G6 --> G7["Layer 7: Math<br/>TLA+ (TLC), Lean 4, Bombadil"]
```

## The 7 layers

| Layer | Name | Idea | Tools | Status |
|---|---|---|---|---|
| 0 | Base | Isolated rootless Podman container, network `sf` | Podman, `node:22-slim` | built |
| 1 | Intent | Restate goal + smallest change before code; pstack skills in `sf-agent` | `AGENTS.md`, `pstack` (MIT), Mermaid | built |
| 2 | Agents | Read-only lead splits/gates; fresh `sf-worker-*` container per ticket; $100 ledger cap | `claude`, `codex`, `grok`, `noodle` (`noodle-run.mjs`, `noodle-gate.mjs`), `ledger.mjs` | built |
| 3 | Signals | Local file inbox + HTTP webhook wake-up; groups events; decision-only digest | `watcher.mjs` (container-only) | built |
| 4 | Codebase | Fix the repo, not the agent: the wrong way does not build | oxlint, dependency-cruiser, TypeScript strict, React Compiler | built |
| 5 | Cleanup | Remove the bad examples agents copy | ast-grep, knip | built |
| 6 | Proof | Done means a `.webm` video; fresh agent tries to break it | Playwright Chromium, `control.mjs`, `break-it.mjs` | built |
| 7 | Math | Formal checks only for parts that must never break | TLA+ (TLC), Lean 4, Bombadil | built |

## Target

`app/` is a small React demo (Vite + TypeScript, strict). Layers 2, 4, 5, and 6 run against it.

## Run

```sh
npm run verify:clean [-- <ref>]  # THE verify command: clean clone of <ref> (default HEAD) on a named branch,
                  # shared lock /tmp/sf-verify.lock, sync-auth, make up, npm ci, make check,
                  # make prove-1..7, gitleaks, make down; one PASS/FAIL line per step, full logs in .verify/
make up           # build localhost/sf-factory:local and start sf-factory on network sf
podman compose -f compose.yaml exec -T factory npm ci   # install npm deps into the mounted repo (required on a fresh clone before make check)
make image-agent  # build localhost/sf-agent:local (claude, codex, grok + pstack skills)
make image-math   # build localhost/sf-math:local (TLA+ TLC + Lean 4)
make sync-auth    # copy access tokens only (no refresh tokens) into gitignored secrets/
make check        # run all 8 checks: check-0 through check-7
make prove-1      # Layer 1 mutants (missing intent rule, missing mermaid)
make prove-2      # Layer 2 mutants (bad worker rejected by lead, over-budget refused)
make prove-3      # Layer 3 mutants (noise leaks, broken grouping)
make prove-4      # Layer 4 mutants (useEffect, any, layer boundary, React Compiler immutability)
make prove-5      # Layer 5 mutants (timers, unused file/export/dependency)
make prove-6      # Layer 6 mutants (broken click, broken greeting)
make prove-7      # Layer 7 mutants (TLA+ budget/gates, Lean budget proof, Bombadil UI bug)
make demo-2       # end-to-end LLM ticket demo (001-counter-reset) with video in evidence/layer2-demo/
make break-6      # fresh agent tries to break the demo app with video in evidence/layer6-break/
make down         # stop and remove the sf stack
```

If `check-4` or `check-5` prints `FAIL native binding missing: <package>`, `npm ci` exited 0 but left out a glibc native binding (seen intermittently, the missing glibc package was not reproduced in 17 successful npm ci runs, 12 with a warm cache and 5 with a cold cache; one further warm run failed with npm ETIMEDOUT and an empty node_modules). Rerun `npm ci`. This check only names the missing package; it does not fix the install.

## Optional parallel forks

By default the factory runs one worker per ticket. Add `--forks 3` to `layers/2-agents/noodle-run.mjs`, or set `"forks": 3` in a ticket, to run three isolated workers in parallel and keep the best one that passes the gates. See [Layer 2](layers/2-agents/README.md#optional-best-of-n-forks) for the budget rules and winner selection.

Each `layers/<n>-<name>/` folder holds that layer's config, `check.sh`, `prove.sh`, and README.

## Agent provider: Claude or Codex

Claude is the default provider. To run every agent of a run on Codex (ChatGPT subscription) instead, add `--provider codex`, or set `SF_PROVIDER=codex`:

```sh
make sync-auth
node layers/2-agents/noodle-run.mjs --mode demo --ticket layers/2-agents/tickets/001-counter-reset.json --provider codex
node layers/2-agents/noodle-run.mjs --mode run --ticket path/to/ticket.json --provider codex --forks 3 --apply
```

`--provider codex` overrides the ticket's `cli`, `leadCli` and models for the lead brief, the worker, every fork, the blind reviewer, and the planning and acceptance leads. A ticket model that is not a `gpt-*` model is replaced by `gpt-6.2-sol` for lead roles and for workers. Without the flag, a ticket can still pick Codex with `"cli": "codex"`. Codex runs as `codex exec --json` inside the agent container. It reports tokens, not dollars, so the ledger records the tokens and an `estimated: true` cost ($0.015 per 1k uncached input and output tokens, $0.0015 per 1k cached input tokens, $0.05 minimum). If `secrets/codex/auth.json` is missing, dispatch refuses before starting a container.

## External target repo on a non-main branch

Run a ticket against an external checkout on a non-main base branch (for example `claude/exciting-newton-qctxq1`) using `--target-branch` to base worktrees on that branch and `--branch-prefix` to keep each ticket on its own branch ready for `bin/sf-publish`:

```bash
node layers/2-agents/noodle-run.mjs \
  --repo /path/to/medcheck-web \
  --target-branch claude/exciting-newton-qctxq1 \
  --branch-prefix sf/ \
  --apply --mode run --provider codex \
  --gate-timeout-ms 900000 \
  --review --review-passes bugs-privacy,structure,comments,adversary \
  --ticket /path/to/ticket.json \
  --out evidence/medcheck
```

The gate container installs target dependencies with `npm ci` (cached in `~/.cache/sf-npm`), installs the target Playwright Chromium revision (cached in `~/.cache/sf-playwright`), and mounts `/tmp` as `tmpfs`.

## Publishing a verified branch and relaying owner questions

Containers hold no GitHub credentials. After `LEAD STATUS: DONE`, the host bot publishes the ticket branch and opens a PR (never forcing and never merging):

```bash
./bin/sf-publish --repo /path/to/medcheck-web \
  --branch sf/001-consent-fixes --base claude/exciting-newton-qctxq1 \
  --title "fix(consent): address review findings" \
  --verify-table evidence/medcheck/verify-table.txt --dry-run
```

To collect pending owner questions from `questions.md` and `parked/*/NOTES.md`, relay answers, and resume without redoing finished tickets (persisted in `<out>/queue-state.json`):

```bash
./bin/sf-questions --out evidence/medcheck --repo /path/to/medcheck-web
# after recording the owner's answers in the ticket/queue:
node layers/2-agents/noodle-run.mjs --queue evidence/medcheck/plan --out evidence/medcheck --resume --mode run
```
