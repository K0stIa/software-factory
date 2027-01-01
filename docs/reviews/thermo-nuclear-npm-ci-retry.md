# Thermo-nuclear review: verify:clean npm ci retry

## Goal
`npm ci` in verify:clean failed twice with registry ECONNRESET. The same environment failure twice belongs in the script.

## Findings
- One small script, `scripts/npm-ci-retry.sh`, runs the given command up to 3 times with backoff of 10s and 30s.
- It retries only when the failed attempt output contains ECONNRESET, ETIMEDOUT, or a registry 5xx. Any other failure returns immediately with the original exit code.
- Every attempt prints its full output, so the npm-ci step log keeps each attempt.
- `verify-clean.sh` changes one line to call it. No check is skipped or weakened.
- `prove-npm-ci-retry.sh` runs from prove-2 and covers retry, non-network failure, the 3-attempt limit, and a mutant with retries disabled.

## Verdict
PASS.
