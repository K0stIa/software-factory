# Layer 7: Math

Status: built.

Formal verification and property-based exploration for the parts of the factory that must never break:

1. **TLA+ (TLC)** — `tla/TicketLifecycle.tla` + `tla/TicketLifecycle.cfg`
   Models the Layer 2 ticket lifecycle (`queued -> dispatched -> worker_done -> gated -> done | rejected`).
   Invariants checked exhaustively by TLC:
   - `BudgetNeverExceeded`: `spent <= Cap`
   - `LeadNeverWrites`: `leadWrote = FALSE`
   - `DoneRequiresGates`: every `done` ticket passed all gates
   - `NoTicketDoneTwice`: each ticket is marked `done` at most once
   - Deadlock freedom (including when the budget cap blocks remaining queued tickets). `LeadNeverWrites` holds because the model gives the lead no write action; `leadWrote` stays `FALSE`.

2. **Lean 4** — `lean/Budget.lean` + `lean/check-equiv.mjs`
   Proves the Layer 2 budget admission rules (`canDispatch`, `ledgerAllows`) with zero `sorry` and zero custom axioms, using only Lean 4 core (`Init`, no Mathlib).
   `lean/check-equiv.mjs` links the spec to the real `layers/2-agents/ledger.mjs`: Lean evaluates `ledgerAllows` with `#eval` on 7 boundary cases, and each result must equal `checkBudget()` on a temp ledger.

3. **Bombadil** — `bombadil/spec.ts` + `bombadil/run-bombadil.mjs`
   Autonomous property-based UI exploration of `app/` using `antithesishq/bombadil` v0.9.0 and the Playwright `chrome-headless-shell` already in `sf-factory`.
   Properties: `greetingAlwaysFormatted`, `counterFormatValid` (`1 click` vs `N clicks`), `counterMonotonic`, plus Bombadil default properties (no uncaught errors, no HTTP >= 400).

## Images

- `localhost/sf-math:local` (`Containerfile.math`): `node:22-slim` + `default-jre-headless` + `tla2tools.jar` v1.8.0 + Lean 4 v4.37.1.
- `localhost/sf-factory:local` (`Containerfile`): adds `bombadil` v0.9.0 binary (~21 MB) and reuses the existing Chromium.

## Run

```sh
make image-math   # build localhost/sf-math:local
make check-7      # run TLC, Lean 4 + ledger equivalence, and Bombadil
make prove-7      # run 4 planted mutants (2 TLA+, 1 Lean, 1 Bombadil UI bug)
```
