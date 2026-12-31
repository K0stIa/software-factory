# Thermo-Nuclear Code Quality Review: Structured Review Findings & Calibration

Scope: PR-1 (`feat/structured-review-findings`) — structured JSON review findings, deterministic threshold policy, advisory preservation, and two-sided calibration fixtures.

## Fixed (High)
1. **Duplicated verdict aggregation rule (`noodle-gate.mjs` vs `review.mjs`):** `noodle-gate.mjs` initially recomputed `overallVerdict` from `allBlocking`/`allEscalations` inline, duplicating the threshold/escalation verdict logic from `review.mjs:evaluateReviewFindings`. Fixed by extracting `resolveVerdict` and `summarizeReviewPasses` in `review.mjs` as the single canonical owner of multi-pass verdict aggregation.

## Recorded (Medium / Low — non-blocking follow-ups)
1. **`runBlindReview` legacy container path (`layers/2-agents/review.mjs`):** `noodle-gate.mjs` dispatches live reviews via `bin/noodle dispatch`, while `runBlindReview` still carries an older direct-`podman` fallback branch. Follow-up: accept an injected dispatcher or remove the unused podman branch once all callers use `bin/noodle`.
2. **`runGates` function length (`layers/2-agents/noodle-gate.mjs`):** `runGates` orchestrates diff budget, target deps, gate containers, blind review, and acceptance in one function (~200 lines). Follow-up: extract `runBlindReviewPasses` into its own helper.
3. **`noodle-run.mjs` file size (>1000 lines):** Pre-existing 1276-line file (+9 lines in this PR). New policy/parsing/calibration logic was kept out of `noodle-run.mjs`, but the file remains a decomposition candidate.
