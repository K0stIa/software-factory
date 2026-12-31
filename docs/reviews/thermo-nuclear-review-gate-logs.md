# Thermo-Nuclear Review: keep gate step logs and Codex raw output

## Root cause

noodle-gate.mjs printed only a truncated tail of each gate step and never wrote the full stdout+stderr to the run out dir. noodle dispatch wrote Codex raw.ndjson into a temp runtime dir and deleted that dir on exit, returning only the final agent message. A failed attempt could not be diagnosed afterwards.

## Fix

- runGates creates <out>/<ticket>/attempt-N/ (N = next unused number, so reruns in the same out dir never overwrite earlier attempts) and writes each gate step log as soon as that step finishes: diff-budget, dependency install, browser install, each verify command, the adversary verify run, review summary, acceptance. Logs go through JSON-aware redaction (decoded string values are redacted, so a secret after an escaped newline is found). Review files written during that gate run are copied into the attempt dir.
- noodle dispatch, when SF_AGENT_RAW_LOG is set and the provider is codex, writes the redacted raw ndjson before the temp runtime dir is removed; read/write errors are reported on stderr. noodle-run sets the path next to the worker log: <out>/<ticket>-worker-attempt-N.codex.ndjson, or <fork out>/worker.codex.ndjson, with a .runN suffix if the name exists. Lead and reviewer sessions are not covered.

## Proof

prove-gate-logs.sh: failing gate then passing gate; checks attempt-1 and attempt-2 logs, exit codes, stdout and stderr markers built at runtime, tail, output beyond the old 2400-char tail, JSON secret redaction. Mutants gate-log-not-written and gate-log-without-output are caught. Go test TestRedactRawSecretsFindsTokenAfterEscapedNewline; mutant codex-raw-text-redaction is caught.

## Findings

- No gate behavior, retry count, or threshold changes. Logging only.
- Generic across tickets and repos.

## Review round 2 fixes

- Acceptance commands run through checkAcceptance's runCommand, whose reasons are cut to 200 chars. Each acceptance command run is now written as its own step log ("acceptance: <cmd>") in the same attempt dir.
- Text redaction missed a token right after an escaped \n, \r or \t when the line was not valid JSON (prefixed, nested, pretty or truncated JSON). The boundary now also accepts a preceding backslash-n/r/t escape, in noodle-gate.mjs and cmd_dispatch.go. JSON-aware redaction still covers unicode escapes such as \u000a, which text redaction cannot see.
- The proof's JSON fixture previously contained a real newline, so it did not exercise JSON redaction. The fixture now contains a literal \u000a escape, the proof asserts the saved JSON line was decoded and redacted, and mutant gate-log-plain-redaction (redactDeep replaced by redactSecrets) is CAUGHT. The Go test fixture now uses \u000a as well, so mutant codex-raw-text-redaction is CAUGHT.
- Still not covered, unchanged: output above the 10 MiB spawnSync maxBuffer is cut; reviewer stderr on exit 0 is not part of the review file; merge-gate logs are written elsewhere.

## Review round 3 fix

- The driver spec acceptance check (noodle-run --acceptance) runs its commands outside the gate and kept only the first 200 chars of a failure. runAcceptanceCheck now writes each acceptance command run, plus target npm ci and Playwright install when they run, under <out>/acceptance/attempt-N/, one dir per check, through the same step logger and redaction as the gate logs. nextAttemptNumber and writeGateStepLog are exported from noodle-gate.mjs for this.
- prove-gate-logs.sh runs the driver acceptance check twice with a failing command that prints 300 lines and a stderr marker; it checks both attempt dirs. Mutant acceptance-log-not-written is CAUGHT.
