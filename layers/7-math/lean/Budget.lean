-- Layer 7: Lean 4 formal model of the Layer 2 budget admission rules (layers/2-agents/ledger.mjs).
-- Amounts are modeled in integer micro-dollars (1 USD = 1_000_000) to avoid floating-point drift.

namespace SoftwareFactory.Budget

def canDispatch (spent est cap runs maxRuns : Nat) : Bool :=
  spent + est <= cap && runs < maxRuns

def ledgerAllows (spent cap runs maxRuns : Nat) : Bool :=
  spent < cap && runs < maxRuns

def totalAfterDispatch (spent est : Nat) : Nat :=
  spent + est

/-- Admitting a dispatch never exceeds the USD cap or the run-count cap. -/
theorem dispatch_preserves_budget (spent est cap runs maxRuns : Nat)
    (h : canDispatch spent est cap runs maxRuns = true) :
    totalAfterDispatch spent est <= cap ∧ runs + 1 <= maxRuns := by
  unfold canDispatch totalAfterDispatch at *
  simp only [Bool.and_eq_true, decide_eq_true_eq] at h
  exact ⟨h.1, h.2⟩

/-- Once spent reaches or exceeds cap, no positive-cost run can be dispatched. -/
theorem cap_reached_blocks_positive (spent est cap runs maxRuns : Nat)
    (hcap : spent >= cap) (hest : est > 0) :
    canDispatch spent est cap runs maxRuns = false := by
  unfold canDispatch
  simp only [Bool.and_eq_false_iff, decide_eq_false_iff_not]
  left
  omega

/-- Matches ledger.mjs checkBudget: spent >= cap is always rejected. -/
theorem ledger_cap_blocks (spent cap runs maxRuns : Nat)
    (hcap : spent >= cap) :
    ledgerAllows spent cap runs maxRuns = false := by
  unfold ledgerAllows
  simp only [Bool.and_eq_false_iff, decide_eq_false_iff_not]
  left
  omega

/-- Matches ledger.mjs checkBudget: runs >= maxRuns is always rejected. -/
theorem ledger_runs_blocks (spent cap runs maxRuns : Nat)
    (hruns : runs >= maxRuns) :
    ledgerAllows spent cap runs maxRuns = false := by
  unfold ledgerAllows
  simp only [Bool.and_eq_false_iff, decide_eq_false_iff_not]
  right
  omega

end SoftwareFactory.Budget
