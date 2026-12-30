#!/bin/sh
# Layer 1 proof: clean head passes; removing intent rule or mermaid diagram fails check-1.
set -u
tmp=$(mktemp -d /tmp/sf-prove-1.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
fail=0

echo "== head =="
if sh layers/1-intent/check.sh > "$tmp/head.log" 2>&1; then
  sed 's/^/  /' "$tmp/head.log"
else
  echo "PROVE FAIL: clean head does not pass"; sed 's/^/  /' "$tmp/head.log"; exit 1
fi

echo "== mutant missing-intent-rule =="
grep -viE "(restate|smallest change)" AGENTS.md > "$tmp/AGENTS.md"
out=$(AGENTS_FILE="$tmp/AGENTS.md" sh layers/1-intent/check.sh 2>&1); code=$?
if [ "$code" -ne 0 ] && echo "$out" | grep -qF "FAIL intent-rule"; then
  echo "  CAUGHT exit=$code"
  echo "$out" | grep -F "FAIL intent-rule" | sed 's/^/  /'
else
  echo "  SURVIVED exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi

echo "== mutant missing-mermaid =="
sed '/```mermaid/,/```/d' README.md > "$tmp/README.md"
out=$(README_FILE="$tmp/README.md" sh layers/1-intent/check.sh 2>&1); code=$?
if [ "$code" -ne 0 ] && echo "$out" | grep -qF "FAIL mermaid-diagram"; then
  echo "  CAUGHT exit=$code"
  echo "$out" | grep -F "FAIL mermaid-diagram" | sed 's/^/  /'
else
  echo "  SURVIVED exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi

[ "$fail" -eq 0 ] && echo "prove-1: ALL MUTANTS CAUGHT" || { echo "prove-1: FAIL"; exit 1; }
