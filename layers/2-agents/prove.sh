#!/bin/sh
# Layer 2 proof: clean head passes; bad worker output is rejected by lead; over-budget and concurrent races are refused.
set -u
tmp=$(mktemp -d /tmp/sf-prove-2.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
fail=0

echo "== head =="
if node layers/2-agents/orchestrate.mjs --mode check --out "$tmp/head" > "$tmp/head.log" 2>&1; then
  sed 's/^/  /' "$tmp/head.log"
else
  echo "PROVE FAIL: clean head does not pass"; sed 's/^/  /' "$tmp/head.log"; exit 1
fi

echo "== mutant bad-worker-gate-fail =="
out=$(node layers/2-agents/orchestrate.mjs --mode reject-mutant --out "$tmp/bad-worker" 2>&1); code=$?
if [ "$code" -ne 0 ] && echo "$out" | grep -qF "LEAD STATUS: REJECTED"; then
  echo "  CAUGHT exit=$code"
  echo "$out" | grep -E "(GATE \[FAIL\]|LEAD STATUS: REJECTED|useEffect)" | head -4 | sed 's/^/  /'
else
  echo "  SURVIVED exit=$code"
  echo "$out" | sed 's/^/    /'
  fail=1
fi

echo "== mutant over-budget-cap =="
cat > "$tmp/full-ledger.jsonl" <<'JSONL'
{"ts":"2026-12-30T00:00:00.000Z","cli":"claude","model":"claude-haiku-5-5","role":"worker","ticket":"t0","tokens":1000,"estUsd":100,"exitCode":0}
JSONL
out=$(node layers/2-agents/orchestrate.mjs --mode check --ledger "$tmp/full-ledger.jsonl" --out "$tmp/over-budget" 2>&1); code=$?
if [ "$code" -eq 2 ] && echo "$out" | grep -qF "LEAD REFUSED (BUDGET BLOCKED)"; then
  echo "  CAUGHT exit=$code"
  echo "$out" | head -2 | sed 's/^/  /'
else
  echo "  SURVIVED exit=$code"
  echo "$out" | sed 's/^/    /'
  fail=1
fi

echo "== mutant concurrent-budget-race =="
race_ledger="$tmp/race-ledger.jsonl"
: > "$race_ledger"
pids=""
for i in 1 2 3 4; do
  (node layers/2-agents/ledger.mjs --ledger "$race_ledger" --budget-usd 1 --est-usd 0.4 --reserve > "$tmp/race-$i.out" 2>&1; echo $? > "$tmp/race-$i.code") &
  pids="$pids $!"
done
for p in $pids; do wait "$p"; done
ok_cnt=0; blk_cnt=0
for i in 1 2 3 4; do
  c=$(cat "$tmp/race-$i.code")
  if [ "$c" -eq 0 ]; then ok_cnt=$((ok_cnt + 1)); elif [ "$c" -eq 2 ]; then blk_cnt=$((blk_cnt + 1)); fi
done
if [ "$ok_cnt" -eq 2 ] && [ "$blk_cnt" -eq 2 ]; then
  echo "  CAUGHT concurrent race: allowed=$ok_cnt blocked=$blk_cnt (cap=1.00, est=0.40 x 4)"
else
  echo "  SURVIVED concurrent race: allowed=$ok_cnt blocked=$blk_cnt"
  fail=1
fi

[ "$fail" -eq 0 ] && echo "prove-2: ALL MUTANTS CAUGHT" || { echo "prove-2: FAIL"; exit 1; }
