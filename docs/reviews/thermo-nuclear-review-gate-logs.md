# Thermo-Nuclear Review: keep gate step logs and Codex raw output

## Root cause

noodle-gate.mjs printed only a truncated tail of each gate step and never wrote the full stdout+stderr to the run out dir. noodle dispatch wrote Codex raw.ndjson into a temp runtime dir and deleted that dir on exit, returning only the final agent message. A failed attempt could not be diagnosed afterwards.

## Fix

- runGates writes every gateResults entry (diff-budget, dependency install, browser install, each verify command, review, acceptance) to <out>/<ticket>/attempt-N/gate-<step>.log, through redactSecrets, including the command in the file name. Review files written during that gate run are copied into the same attempt dir. noodle-run passes the attempt number; standalone gate runs number attempts by existing attempt dirs.
- noodle dispatch, when SF_AGENT_RAW_LOG is set and the provider is codex, writes the redacted raw ndjson to that path before the temp runtime dir is removed. noodle-run sets it to <out>/<ticket>-worker-attempt-N.codex.ndjson for serial workers and <fork out>/worker.codex.ndjson for forks.

## Findings

- No gate behavior, retry count, or threshold changes. Logging only.
- Generic across tickets and repos.
- Proof: prove-gate-logs.sh runs a failing gate and a passing gate, checks both attempt logs exist and a fake token is redacted; mutant gate-log-not-written is caught.
