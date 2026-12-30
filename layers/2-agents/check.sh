#!/bin/sh
# Layer 2, Agents: verify read-only lead, ticket schema, budget cap, and isolated worker container + gates 4/5/6.
set -eu
node layers/2-agents/orchestrate.mjs --mode check --out evidence/layer2-check
echo "check-2: ALL PASS"
