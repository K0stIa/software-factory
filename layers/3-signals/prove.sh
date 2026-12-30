#!/bin/sh
# Layer 3 proof: clean head passes; planted signal-filtering/grouping bugs fail check-3.
set -u
here=layers/3-signals
tmp=$(mktemp -d /tmp/sf-prove-3.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
fail=0

echo "== head =="
if SIGNALS_DIR="$tmp/head-sig" sh "$here/check.sh" > "$tmp/head.log" 2>&1; then
  sed 's/^/  /' "$tmp/head.log"
else
  echo "PROVE FAIL: clean head does not pass"; sed 's/^/  /' "$tmp/head.log"; exit 1
fi

run_mutant() {
  name=$1; sed_expr=$2; expect=$3
  dir="$tmp/$name"
  mkdir -p "$dir/layers/3-signals"
  cp "$here/check.sh" "$dir/layers/3-signals/check.sh"
  sed "$sed_expr" "$here/watcher.mjs" > "$dir/layers/3-signals/watcher.mjs"
  out=$(cd "$dir" && SIGNALS_DIR="$tmp/$name-sig" sh layers/3-signals/check.sh 2>&1); code=$?
  echo "== mutant $name =="
  if [ "$code" -ne 0 ] && echo "$out" | grep -qF -- "$expect"; then
    echo "  CAUGHT exit=$code"
    echo "$out" | grep -F -- "$expect" | head -3 | sed 's/^/  /'
  else
    echo "  SURVIVED exit=$code (expected failure containing: $expect)"
    echo "$out" | sed 's/^/    /'
    fail=1
  fi
}

run_mutant noise-leaks 's/DECISION_KINDS = new Set.*/DECISION_KINDS = new Set(["decision", "alert", "info", "noise"]);/' "Expected 2 dropped noise events"
run_mutant no-grouping 's/ev.group ||/ev.id ||/' "Expected 2 grouped decisions"

[ "$fail" -eq 0 ] && echo "prove-3: ALL MUTANTS CAUGHT" || { echo "prove-3: FAIL"; exit 1; }
