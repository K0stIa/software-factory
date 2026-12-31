# Thermo-Nuclear Code Quality Review: Call-Site Context & SCOPE_ESCALATION

Scope: PR-2 (`feat/review-callsites-and-scope-escalation`) — deterministic call-site extraction for blind review prompts and `SCOPE_ESCALATION` owner round-trip parking.

## Fixed (High)
1. **Secret redaction before prompt injection (`noodle-gate.mjs`):** `callSitesRes.text` was redacted when written to `review-callsites.txt` but passed raw into `extra.callSites`. Fixed by redacting once into `callSitesText` before both prompt injection and artifact persistence.

## Recorded (Medium / Low — non-blocking follow-ups)
1. **Export list & multi-line route extraction (`layers/2-agents/callsites.mjs`):** Line-based extraction covers JS/TS/CJS/Go/Python exports, `app.<method>('/...')`, `/api/...`, and `type:`/`emit()` messages, but not brace re-export lists (`export { a, b }`) or multi-line route registrations. Follow-up: add brace-export parsing or optional AST pass.
2. **Duplicate `result.json` reads (`layers/2-agents/noodle-run.mjs`):** `readGateFailure` and the new `gateStatus` check both read `<outRoot>/<ticketId>/result.json`. Follow-up: unify into `readGateResult(outRoot, ticketId)`.
