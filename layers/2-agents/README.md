# Layer 2: Agents

Status: built.

## Architecture

- **Lead (`sf-lead-*`):** runs in `localhost/sf-agent:local` with the repository mounted read-only (`:ro,Z`). It splits tickets, dispatches workers, and verifies results. Any write attempt to `/work` fails with `Read-only file system`.
- **Workers (`sf-worker-*`):** each ticket gets its own fresh container on an isolated copy of the repository.
- **Ticket queue (`layers/2-agents/tickets/*.json`):** structured JSON with `id`, `outcome`, `constraints`, `verify` commands, `budgetUsd`, `cli`, and `model`.
- **Budget ledger (`evidence/ledger.jsonl`):** hard cap ($100 default, `SF_BUDGET_USD`). The lead refuses to dispatch new work once the cap is reached.
- **Gates:** before marking a ticket `done`, the lead runs Layer 4 (codebase), Layer 5 (cleanup), and Layer 6 (Playwright video proof) against the worker's copy. Any failing gate rejects the ticket.

## Commands

- `make check-2` — deterministic verification of read-only lead, budget check, isolated worker container, and gates 4/5/6.
- `make prove-2` — proves clean head passes, a worker breaking Layer 4 is rejected by the lead, and an over-budget ledger is refused.
- `make demo-2` — runs ticket `001-counter-reset` end-to-end with a real model (`claude-haiku-5-5`), writing diff, gate results, and Playwright video to `evidence/layer2-demo/`.
