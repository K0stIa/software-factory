# Thermo-Nuclear Review: budget stop before each dispatch

## Root cause

Ticket admission checks the run total plus the ticket budget once, before the ticket starts. It does not reserve that amount. Each later dispatch reserves only its own call cap, and that reservation uses the ledger default run cap of $100 unless SF_BUDGET_USD is set. Stage A passed --budget-usd 50 to the driver only, so retries and review passes were not checked against $50.

The ticket cap is the per-call --budget-usd, not a cumulative ticket limit. A3 spent about $38.84 on worker attempts alone, against a $15 ticket cap. Retries, reviews, and the replan continued after the ticket had already spent its cap. The run ended at $51.81 against $50.

A4 and A6 were refused for budget, but their parked notes still said dependency_failed from an earlier block. Budget refusal did not write the park reason.

## Fix

Before each lead, worker retry, review pass, replan, and fork dispatch, budgetBeforeDispatch stops with BUDGET STOP when the ticket or the run has no budget left. Otherwise the call budget is capped at the remaining ticket and run budget. One in-flight call can still exceed a cap if the provider bills more than that call's cap.

Dispatch also exports the run cap as SF_BUDGET_USD so the ledger reservation sees the same run cap.

A ticket refused or stopped for budget is parked with reason budget.

## Findings

- noodle-run.mjs was already over 1000 lines. The new decision lives in ledger.mjs; call sites only ask allowDispatch.
- Medium: ticket spend is matched by dispatch name suffixes. A future dispatch name that does not follow those suffixes would not count toward the ticket cap.
- Low: fork reservations are ignored for the pre-dispatch run check, because those reservations already hold the fork budget. The committed spend is still checked.
