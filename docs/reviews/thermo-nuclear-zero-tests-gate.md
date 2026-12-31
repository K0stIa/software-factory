# Thermo-Nuclear Review: zero-test verify runs fail closed

Scope: `fix/reject-git-diff-verify-flags`. Question: is rejecting `--changed` the root-cause fix?

## Decision

Rejecting flags is a symptom guard. It lists flag spellings, and `--since` also matches unrelated commands. The fault is in the gate: a verify command that exits 0 after running zero tests counted as PASS. Reproduced on a copy of medcheck-web:

- `storybook tools test run --changed` prints "No stories changed, so no tests ran." and exits 0 in the gate container, because the worktree `.git` file points outside the mounted `/work`.
- The same happens in a plain repo after the change is committed, and the driver commits before the gates. So mounting git metadata would not fix it.
- `node --test` with no test files prints "tests 0" and exits 0.

Fix: `runGates` fails a verify command whose output reports that zero tests ran. Both the single and forks paths go through `runGates`.

The flag rejection stays for one reason: on `--resume` the saved A3 re-plan contains `--changed`. Reuse re-runs `validateReplannedTicket`, which calls `validateTicket`, so the saved plan is refused and the lead re-plans A3. Without the rejection the saved plan would be reused and A3 would fail the gate on every retry. `--since` is removed from the list because it is not a test-selection flag.

## Findings

- High: none remaining after the gate change.
- Medium: detection reads runner output text. A runner with a different zero-test message is not caught. New messages can be added to `ZERO_TESTS_PATTERNS`.
- Medium: a verify command that legitimately runs zero tests, for example a filtered suite with no matches, now fails. That is intended for a ticket gate, but a ticket that relies on it must change its verify command.
- Low: the flag denylist still names specific flags. It is kept only to invalidate saved re-plans.

## Design review (one call)

VERDICT: PASS. No critical or high findings.

Medium and low, not blocking:
- A queue ticket that itself contains `--changed` cannot be re-planned: keeping the command fails the flag check, dropping it fails the "preserve original verify" check. It fails closed but cannot recover. The stage-A queue tickets do not contain `--changed`; only the saved A3 re-plan does.
- Output patterns miss some runners (mocha "0 passing", go "[no test files]", cargo "running 0 tests") and coloured output.
- The phrase "no tests ran" anywhere in output fails the gate, including combined commands.
- The adversary review pass still sees the raw exit code; it only feeds review.
- Prompt lines mention only missing .git, not the commit-before-gate order.
