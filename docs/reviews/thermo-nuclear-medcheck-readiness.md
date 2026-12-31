# Thermo-nuclear review: PR #8 medcheck-web readiness

Reviewed `origin/main...101ee33` (branch `feat/medcheck-readiness`) against the thermo-nuclear code quality review standard, plus the safety of `bin/sf-publish`, timeout plumbing and `--resume`.

## Fixed in this review

| Severity | Where | Problem | Fix |
|---|---|---|---|
| high | noodle/worktree/commands.go:24 | Found by the live run: `noodle worktree create` appended `.worktrees/` to the target `.gitignore`. The gate diff compares the root working tree with the worktree, so every external target whose `.gitignore` does not already ignore `.worktrees/` (including medcheck-web) showed a `.gitignore` change the worker never made, and the 4-pass blind review rejected a correct change. | 3c6ba1d writes the ignore line to `.git/info/exclude` instead, so the target working tree stays clean. |
| high | layers/2-agents/noodle-run.mjs runAcceptancePhase | Found by the live retry: with `--branch-prefix` the ticket commit goes to `<prefix><id>` and the base stays untouched, but post-queue acceptance read the base checkout. The ticket printed `LEAD STATUS: DONE`, yet acceptance reported `farewell` missing and `RUN STATUS: NOT DONE`. | 86fbfca checks out the single ticket branch into a temporary detached worktree for acceptance and removes it afterwards. With several tickets on separate branches, acceptance still reads the base checkout (follow-up). |
| high | layers/2-agents/noodle-run.mjs:375, :634 | `--gate-timeout-ms` / `SF_GATE_TIMEOUT_MS` from the CLI was never passed to the `runGates` call the driver makes itself; only the later merge hook saw it through the environment. Repro: ticket with `verify: ["sleep 4"]` and `--gate-timeout-ms 1500` printed `GATE [PASS] sleep 4`. | ccaba3c passes `ticket.gateTimeoutMs \|\| opts.gateTimeoutMs` to both gate calls and adds a prove-2 mutant. |
| high | layers/2-agents/noodle-run.mjs:1029, layers/2-agents/acceptance.mjs:96 | A `command` acceptance item ran in a bare container without the target `npm ci`, npm cache or Playwright cache, so `npm run verify` on an external target failed after the queue. The follow-up ticket runs `acceptance.mjs` inside the gate container, where podman does not exist (`ENOENT`), so the command always exited 1. | 0d43e4e runs post-queue command checks through `runGateContainer` after `ensureTargetDeps` / `ensureTargetBrowsers`, and `acceptance.mjs` runs the command directly when podman is absent. |

## Follow-ups (not blocking)

| Severity | Where | Problem |
|---|---|---|
| medium | layers/2-agents/noodle-run.mjs:500 | `reviewFork` always builds the single default blind-review prompt, so `--review-passes handoff` has no effect when `--forks` > 1. Default `--forks 1` is unaffected. |
| medium | layers/2-agents/acceptance.mjs:96 | Running `acceptance.mjs` by hand on the host against an external repo still uses a bare container without target `npm ci`. The driver and gate paths are fixed. |
| low | layers/2-agents/noodle-run.mjs:359, :609 | Default worker timeout changed from 240 s to 600 s without a README note. |
| low | layers/2-agents/noodle-gate.mjs:160 | `ensureTargetDeps` skips `npm ci` when `node_modules/.bin` exists, so a stale install after a lockfile change is reused. |
| low | layers/2-agents/noodle-run.mjs | File grew from 1105 to 1163 lines in the PR (+58) and to about 1210 with these fixes. The additions are small helpers (merge target, gate env, queue state); not a material spaghetti increase, so no extraction in this PR. The file was already over 1000 lines on main. |
| low | bin/sf-publish:70 | Only `main` and `master` are treated as protected besides `--base`. A default branch with another name is protected only when passed as `--base`. Verified: `main`, `master`, `refs/heads/main`, `MAIN` and the base branch are refused; push is `git push -u origin <branch>` with no force and no refspec, and nothing merges. |
