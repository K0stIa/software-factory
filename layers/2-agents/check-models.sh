#!/bin/sh
# Verifies claude, codex, and grok CLIs inside localhost/sf-agent:local with one tiny call each.
# Note: grok Super subscription covers Grok models (grok-4.7); Claude/GPT via grok require extra credits,
# so Claude models run via claude CLI and OpenAI/GPT models run via codex CLI.
set -u
fail=0

run_one() {
  label=$1; cli=$2; model=$3; expect=$4
  out=$(node layers/2-agents/run-agent.mjs --cli "$cli" --model "$model" --role check-models --prompt "Reply with exactly one word: $expect" 2>&1); code=$?
  reply=$(echo "$out" | grep -F "$expect" | tail -n 1 | tr -d '')
  if [ "$code" -eq 0 ] && [ -n "$reply" ]; then
    echo "PASS $label ($cli / $model) -> $reply"
  else
    echo "FAIL $label ($cli / $model) exit=$code"
    echo "$out" | tail -n 10 | sed 's/^/    /'
    fail=1
  fi
}

run_one "claude-sub" claude claude-haiku-5-5 CLAUDE_OK
run_one "codex-sub"  codex  gpt-6-luna       CODEX_OK
run_one "grok-sub"   grok   grok-4.7         GROK_OK

node layers/2-agents/ledger.mjs --check
[ "$fail" -eq 0 ] && echo "check-models: ALL PASS" || { echo "check-models: FAIL"; exit 1; }
