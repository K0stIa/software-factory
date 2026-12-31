---- MODULE TicketLifecycle ----
EXTENDS Naturals

\* Models noodle-core Order/Stage lifecycle with rootless Podman isolation,
\* atomic budget ledger enforcement, and deterministic pre-merge gates (Layers 4-6).
CONSTANTS Tickets, Cap, Cost

VARIABLES status, gatesPassed, doneCount, spent, leadWrote, planned, runtime

vars == <<status, gatesPassed, doneCount, spent, leadWrote, planned, runtime>>

States == {"queued", "dispatched", "worker_done", "gated", "done", "rejected"}
Runtimes == {"none", "podman", "host"}

Init ==
  /\ status = [t \in Tickets |-> "queued"]
  /\ gatesPassed = [t \in Tickets |-> FALSE]
  /\ doneCount = [t \in Tickets |-> 0]
  /\ spent = 0
  /\ leadWrote = FALSE
  /\ planned = FALSE
  /\ runtime = [t \in Tickets |-> "none"]

\* Noodle scheduler/lead promotes orders-next.json -> orders.json (read-only on repo)
Plan ==
  /\ ~planned
  /\ planned' = TRUE
  /\ UNCHANGED <<status, gatesPassed, doneCount, spent, leadWrote, runtime>>

\* Noodle PodmanDispatcher reserves budget atomically and launches sf-agent container
Dispatch(t) ==
  /\ planned
  /\ status[t] = "queued"
  /\ spent + Cost <= Cap
  /\ status' = [status EXCEPT ![t] = "dispatched"]
  /\ runtime' = [runtime EXCEPT ![t] = "podman"]
  /\ spent' = spent + Cost
  /\ UNCHANGED <<gatesPassed, doneCount, leadWrote, planned>>

\* Cook finishes work in isolated linked worktree
WorkerFinish(t) ==
  /\ status[t] = "dispatched"
  /\ status' = [status EXCEPT ![t] = "worker_done"]
  /\ UNCHANGED <<gatesPassed, doneCount, spent, leadWrote, planned, runtime>>

\* Noodle pre-merge GateRunner runs deterministic Layers 4-6 + diff-cap + blind review
RunGates(t, pass) ==
  /\ status[t] = "worker_done"
  /\ status' = [status EXCEPT ![t] = "gated"]
  /\ gatesPassed' = [gatesPassed EXCEPT ![t] = pass]
  /\ UNCHANGED <<doneCount, spent, leadWrote, planned, runtime>>

\* Noodle merges worktree into base branch only when deterministic gates pass
MarkDone(t) ==
  /\ status[t] = "gated"
  /\ gatesPassed[t] = TRUE
  /\ doneCount[t] = 0
  /\ status' = [status EXCEPT ![t] = "done"]
  /\ doneCount' = [doneCount EXCEPT ![t] = @ + 1]
  /\ UNCHANGED <<gatesPassed, spent, leadWrote, planned, runtime>>

\* Gate failure blocks merge and parks ticket NOTES.md
MarkRejected(t) ==
  /\ status[t] = "gated"
  /\ gatesPassed[t] = FALSE
  /\ status' = [status EXCEPT ![t] = "rejected"]
  /\ UNCHANGED <<gatesPassed, doneCount, spent, leadWrote, planned, runtime>>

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
  /\ runtime \in [Tickets -> Runtimes]

BudgetNeverExceeded == spent <= Cap
LeadNeverWrites == leadWrote = FALSE
NoHostExecution == \A t \in Tickets : runtime[t] # "host"
DoneRequiresGates == \A t \in Tickets : status[t] = "done" => gatesPassed[t] = TRUE
NoTicketDoneTwice == \A t \in Tickets : doneCount[t] <= 1
DispatchRequiresPlan == \A t \in Tickets : status[t] # "queued" => planned
====
