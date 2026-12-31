# Thermo-Nuclear Review: raise default per-pass review budget cap

## Root cause

noodle-gate.mjs hardcoded 0.5 ($0.50) as the requested budget for every live blind-review pass (dispatchBlindReview), and noodle-run.mjs (reviewFork) also capped fork reviews at 0.5. When reviewing larger diffs with an adversary pass (which includes verify output and call-site context) on Opus, Claude CLI receives --max-budget-usd 0.50, exceeds $0.50 mid-pass, and exits 1 with an empty dispatch error.

## Fix

Raise DEFAULT_REVIEW_PASS_BUDGET_USD from 0.5 to 2 in noodle-gate.mjs, and match Math.min(2, ticket.budgetUsd) in reviewFork. budgetBeforeDispatch still bounds every review pass by both ticketRemaining and runRemaining, so neither the ticket cap nor the run cap is loosened.

## Findings

- Minimal change (one named constant in noodle-gate.mjs, matching literal in reviewFork). No new flags or layers.
- Generic across all repos, tickets, and review providers.
