# Thermo-Nuclear Review: budget review follow-ups

Scope: fix/budget-review-followups, against merged main fc4452e.

## Findings addressed

- The zero-tests detector treated a passing go or cargo run as zero tests when another package printed [no test files] or running 0 tests. It now fails only when a zero-test marker is present and the output has no sign that any test ran.
- spendForTicket summed every matching ledger row, including earlier runs that reused a ticket id. A new run writes a run-start marker. --resume does not write one, so the current run keeps its spend.
- Fork admission reserved $0.10 for the lead, while the lead dispatch can reserve $0.25. Admission now reserves $0.25. A lead dispatch refused by the ledger with exit 2 returns budget_stop, so the queue parks it with reason budget.

## Findings

- No structural regression. The checks stay in the existing helpers.
- Low: positive-test detection is text based. A runner whose passing output matches none of those phrases can still be failed if it also prints a zero-test marker.
