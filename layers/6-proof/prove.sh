#!/bin/sh
# Layer 6 proof: clean head passes with video; planted behavior bugs fail check-6.
set -u
here=layers/6-proof
tmp=$(mktemp -d /tmp/sf-prove-6.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
fail=0

echo "== head =="
if EVIDENCE_DIR="$tmp/head-ev" sh "$here/check.sh" > "$tmp/head.log" 2>&1; then
  sed 's/^/  /' "$tmp/head.log"
else
  echo "PROVE FAIL: clean head does not pass"; sed 's/^/  /' "$tmp/head.log"; exit 1
fi

run_mutant() {
  name=$1; target=$2; expect=$3; content=$4
  dir="$tmp/$name"
  mkdir -p "$dir"
  tar -C /work --exclude=./node_modules --exclude=./.git --exclude=./evidence --exclude=./secrets -cf - . | tar -C "$dir" -xf -
  ln -s /work/node_modules "$dir/node_modules"
  mkdir -p "$dir/$(dirname "$target")"
  printf '%s
' "$content" > "$dir/$target"
  out=$(cd "$dir" && EVIDENCE_DIR="$tmp/$name-ev" sh "$here/check.sh" 2>&1); code=$?
  echo "== mutant $name ($target) =="
  if [ "$code" -ne 0 ] && echo "$out" | grep -qF -- "$expect"; then
    echo "  CAUGHT exit=$code"
    echo "$out" | grep -F -- "$expect" | head -3 | sed 's/^/  /'
  else
    echo "  SURVIVED exit=$code (expected failure containing: $expect)"
    echo "$out" | sed 's/^/    /'
    fail=1
  fi
}

run_mutant broken-click app/src/features/counter/Counter.tsx 'Expected counter after 1 click "1 click"' 'import { useState } from "react";
import { formatCount } from "../../shared/format";

export function Counter() {
  const [count, setCount] = useState(0);
  return (
    <button type="button" onClick={() => setCount(count)}>
      {formatCount(count)}
    </button>
  );
}'

run_mutant broken-greeting app/src/features/greeting/Greeting.tsx 'Expected h1 "Hello, Factory"' 'import { capitalize } from "../../shared/format";

export function Greeting({ name }: { name: string }) {
  return <h1>Hi, {capitalize(name)}</h1>;
}'

[ "$fail" -eq 0 ] && echo "prove-6: ALL MUTANTS CAUGHT" || { echo "prove-6: FAIL"; exit 1; }
