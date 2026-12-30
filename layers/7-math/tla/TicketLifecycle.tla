---- MODULE TicketLifecycle ----
EXTENDS Naturals

CONSTANTS Tickets, Cap, Cost

VARIABLES status, gatesPassed, doneCount, spent, leadWrote, planned

vars == <<status, gatesPassed, doneCount, spent, leadWrote, planned>>

States == {"queued", "dispatched", "worker_done", "gated", "done", "rejected"}

Init ==
  /\ status = [t \in Tickets |-> "queued"]
  /\ gatesPassed = [t \in Tickets |-> FALSE]
  /\ doneCount = [t \in Tickets |-> 0]
  /\ spent = 0
  /\ leadWrote = FALSE
  /\ planned = FALSE

Plan ==
  /\ ~planned
  /\ planned' = TRUE
  /\ UNCHANGED <<status, gatesPassed, doneCount, spent, leadWrote>>

Dispatch(t) ==
  /\ planned
  /\ status[t] = "queued"
  /\ spent + Cost <= Cap
  /\ status' = [status EXCEPT ![t] = "dispatched"]
  /\ spent' = spent + Cost
  /\ UNCHANGED <<gatesPassed, doneCount, leadWrote, planned>>

WorkerFinish(t) ==
  /\ status[t] = "dispatched"
  /\ status' = [status EXCEPT ![t] = "worker_done"]
  /\ UNCHANGED <<gatesPassed, doneCount, spent, leadWrote, planned>>

RunGates(t, pass) ==
  /\ status[t] = "worker_done"
  /\ status' = [status EXCEPT ![t] = "gated"]
  /\ gatesPassed' = [gatesPassed EXCEPT ![t] = pass]
  /\ UNCHANGED <<doneCount, spent, leadWrote, planned>>

MarkDone(t) ==
  /\ status[t] = "gated"
  /\ gatesPassed[t] = TRUE
  /\ doneCount[t] = 0
  /\ status' = [status EXCEPT ![t] = "done"]
  /\ doneCount' = [doneCount EXCEPT ![t] = @ + 1]
  /\ UNCHANGED <<gatesPassed, spent, leadWrote, planned>>

MarkRejected(t) ==
  /\ status[t] = "gated"
  /\ gatesPassed[t] = FALSE
  /\ status' = [status EXCEPT ![t] = "rejected"]
  /\ UNCHANGED <<gatesPassed, doneCount, spent, leadWrote, planned>>

Terminal ==
  /\ \A t \in Tickets :
       status[t] \in {"done", "rejected"}
       \/ (status[t] = "queued" /\ spent + Cost > Cap)
  /\ UNCHANGED vars

Next ==
  \/ Plan
  \/ \E t \in Tickets :
       \/ Dispatch(t)
       \/ WorkerFinish(t)
       \/ \E pass \in BOOLEAN : RunGates(t, pass)
       \/ MarkDone(t)
       \/ MarkRejected(t)
  \/ Terminal

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ status \in [Tickets -> States]
  /\ gatesPassed \in [Tickets -> BOOLEAN]
  /\ doneCount \in [Tickets -> 0..2]
  /\ spent \in 0..(Cap + Cost)
  /\ leadWrote \in BOOLEAN
  /\ planned \in BOOLEAN

BudgetNeverExceeded == spent <= Cap
LeadNeverWrites == leadWrote = FALSE
DoneRequiresGates == \A t \in Tickets : status[t] = "done" => gatesPassed[t] = TRUE
NoTicketDoneTwice == \A t \in Tickets : doneCount[t] <= 1
DispatchRequiresPlan == \A t \in Tickets : status[t] # "queued" => planned
====
