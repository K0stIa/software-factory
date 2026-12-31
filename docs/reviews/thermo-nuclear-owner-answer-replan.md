# Thermo-Nuclear Code Quality Review: Owner-Answer Per-Ticket Re-Plan

Scope: `feat/owner-answer-replan` — `bin/sf-questions answer`, `owner-answers.json`, per-ticket read-only lead re-plan with `validateReplannedTicket`, and idempotent `--resume` via answer hashes in `queue-state.json`.

## Fixed High Findings

1. **Stale `remainingUsd` across `planRounds` (`layers/2-agents/noodle-run.mjs`):** `remainingUsd` was computed once before the `planRounds` loop, so a lead retry in round 2+ validated against pre-round-1 budget. Fixed by recomputing `summarizeLedger` inside each round before dispatch and before `validateReplannedTicket`.
2. **Unvalidated `dependsOn` references in re-planned tickets (`layers/2-agents/plan.mjs`):** a lead re-plan could invent an unknown `dependsOn` ticket id and deadlock the queue. Fixed by passing `knownIds` into `validateReplannedTicket` and rejecting unknown dependency ids.
3. **Unvalidated cached re-plan reuse (`layers/2-agents/noodle-run.mjs`):** reusing `<out>/replanned/<id>.json` on `--resume` skipped schema/id validation. Fixed by running `validateReplannedTicket` (schema/id/deps) on the loaded file before returning it.

## Medium Findings (Non-Blocking)

1. **`questions.md` free-form lines stay visible after `sf-questions answer`:** `sf-questions` filters answered `parked/<id>/NOTES.md` entries by `ticketId`, whereas `questions.md` lines have no structured `ticketId` field. Switching `questions.md` to structured JSONL or clearing answered lines is deferred as a separate cleanup.
2. **Eager vs lazy re-planning in `runQueue`:** answered non-completed tickets are re-planned at the start of `runQueue` before execution begins. If an earlier ticket fails, a later answered ticket has already spent one lead re-plan call. Acceptable for current small queues; lazy re-planning when a ticket enters `ready` can be done later if queues grow large.
3. **Whole-queue pending budget sum:** `validateReplannedTicket` checks the re-planned ticket against remaining budget rather than summing all other pending tickets' budgets.
4. **Second answer baseline:** a second owner answer for the same ticket re-plans from the original queue ticket rather than the prior re-plan.
