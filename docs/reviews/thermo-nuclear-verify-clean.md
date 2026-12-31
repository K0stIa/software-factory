# Thermo-nuclear review: verify:clean

Head reviewed: 05499c7 (diff against origin/main f8f8163).

## Goal
One command that repeats every manual verify fix from 2026-12-31: fresh clone, npm ci, named branch, shared lock, auth refresh, Go on PATH, full logs.

## Findings
- Structure: one shell script, two phases. The parent clones and checks out a named branch, then re-executes itself under `flock /tmp/sf-verify.lock`. The locked phase owns `make down` in its EXIT trap, so the container is torn down only by the process that holds the lock. No extra layers.
- Named branch: the clone checks out `verify-clean/<stamp>-<pid>` and asserts `git symbolic-ref` equals that branch and HEAD equals the requested sha. Detached HEAD cannot pass this step.
- Logs: every step writes stdout and stderr to its own file in `.verify/clean-<stamp>-<pid>/` (gitignored). The first failure prints FAIL, the log path and the last 20 lines, then exits non-zero.
- prove-2 change: four mutants use "codex auth not staged" as their observation. On f8f8163, prove-2 passes without `secrets/` and fails with synced `secrets/` (measured). The fix hides `secrets/` only while those mutants run and restores it on normal exit and on INT/TERM/HUP. No assertion changed, so no check is weaker.
- Minor: a signal sent to the parent while it waits for the lock removes the temp clone. Normal runs are unaffected. Not a blocker.
- Minor: the internal `--locked` argument is not a public interface. Acceptable for a script with one caller.

## Verdict
PASS. No structural regression, no weakened check.
