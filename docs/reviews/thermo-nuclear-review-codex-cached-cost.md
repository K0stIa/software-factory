# Thermo-Nuclear Review: bill Codex cached input below the input rate

## Root cause

extractCodexCost in noodle/dispatcher/podman_dispatcher.go summed input_tokens + output_tokens and priced every token at $0.015 per 1k. cached_input_tokens is a subset of input_tokens, so cached input was billed at the full input rate. On long agent sessions most input is cached, so the ledger overstated Codex spend and tickets hit their budget cap early.

## Fix

Parse cached_input_tokens, clamp it to [0, input_tokens] per turn, and bill it at $0.0015 per 1k (one tenth of the $0.015 rate). Uncached input and output stay at $0.015 per 1k. The $0.05 floor and the "no usage report charges the reserved cap" rule are unchanged. The ledger tokens field stays input + output.

## Consistency and invariants

- ledger.mjs estimateUsd only receives a token total and keeps billing every token at $0.015 per 1k. That is an upper bound on the new Go estimate, so it never undercounts it. The dispatcher passes the Go-computed --est-usd to the ledger.
- layers/7-math/lean/Budget.lean models admission (spent + est <= cap) over abstract amounts. It does not model token pricing. The reservation is still the dispatch cap, and the recorded charge can only decrease, so the recorded charge never increases compared with before.

## Findings

- Smallest change: one constant and the cached split in one function. No new flags.
- Generic: no ticket, repo, or model special case.
- Rate choice: one tenth of the existing conservative rate keeps the same conservatism margin as the full rate and stays above published cached prices for current OpenAI models (5 to 10 percent of input).
