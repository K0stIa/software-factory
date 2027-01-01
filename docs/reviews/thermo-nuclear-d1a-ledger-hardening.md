# Thermo-nuclear review: D1a ledger hardening

Head reviewed: fe205aa (diff against origin/main 0f618d6).

## Goal
D1a of the clean-noodle plan (architect plan section 8c): harden layers/2-agents/ledger.mjs so a reservation is charged once (I1), env and arguments cannot raise the budget or run limits (I2), and a fork reservation can be claimed once without leaving <id>.json (I4).

## Findings
- Structure: the ledger stays one file (563 lines, under 1k; prove-budget-stop copies it alone). One rule decides charges: if a row with the reservationId exists, a later record appends only the excess. The reaper, the claimed release and recordRun all go through that rule, so crash leftovers (row plus file) are not charged twice.
- Locking: every mutation reaps inside the existing ledger lock. releaseReservation now takes the lock and uses an unlocked helper, so there is no re-entrant lock.
- Limits: HARD_MAX_BUDGET_USD = 100 and HARD_MAX_RUNS = 200 are literals. Lower values from env or arguments still apply; zero, negative and non-numeric env values stay closed or become closed.
- Minor: spendForTicket scans the run-start markers twice (once for the index, once for the timestamp). Kept separate so the existing cross-run mutant in prove-budget-stop still matches its exact line.
- Minor: the prove script is 376 lines of fixtures and mutants. It is a rerunnable lever, not production code.
- No check is weakened: prove-budget-stop, prove-forks, prove-dispatch-cancel and the Lean equivalence check pass unchanged.

Verdict: PASS

## Follow-up after Opus review of f61dc49
Opus found that a whitespace-only SF_BUDGET_USD or SF_MAX_RUNS was treated as unset and opened the cap to the maximum, while origin/main refused it. envLimit now treats only unset or "" as absent. The caps check covers both whitespace cases, and mutant whitespace-env-opens is caught.

## Follow-up after verify:clean on f61dc49
verify:clean failed at check-5: knip reported duplicate exports HARD_MAX_BUDGET_USD|DEFAULT_BUDGET_USD and HARD_MAX_RUNS|DEFAULT_MAX_RUNS. The hard maxima are now module-private constants; the exported defaults alias them. The WARN lines for unreadable reservation files were removed, because the Go dispatcher parses stdout and stderr together and a warning would turn a successful reserve into a refusal.
