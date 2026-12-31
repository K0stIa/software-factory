#!/bin/sh
# Layer 4 proof: clean head passes, each planted mutant fails check-4 with its own error.
# Mutants live only in a temporary copy under /tmp inside the container.
set -u
here=layers/4-codebase
tmp=$(mktemp -d /tmp/sf-prove-4.XXXXXX)
hidden=
restore_binding() {
  if [ -n "$hidden" ]; then
    mv "$hidden.hidden" "$hidden" && hidden=
  fi
}
trap 'restore_binding; rm -rf "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
fail=0

echo "== head =="
if sh "$here/check.sh" > "$tmp/head.log" 2>&1; then
  sed 's/^/  /' "$tmp/head.log"
else
  echo "PROVE FAIL: clean head does not pass"; sed 's/^/  /' "$tmp/head.log"; exit 1
fi

# name | file to create or overwrite | expected text in the failure output
run_mutant() {
  name=$1; target=$2; expect=$3; content=$4
  dir="$tmp/$name"
  mkdir -p "$dir"
  tar -C /work --exclude=./node_modules --exclude=./.git -cf - . | tar -C "$dir" -xf -
  ln -s /work/node_modules "$dir/node_modules"
  mkdir -p "$dir/$(dirname "$target")"
  printf '%s\n' "$content" > "$dir/$target"
  out=$(cd "$dir" && sh "$here/check.sh" 2>&1); code=$?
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

run_mutant oxlint-use-effect app/src/features/counter/Counter.tsx "no-restricted-imports" 'import { useEffect, useState } from "react";
import { formatCount } from "../../shared/format";

export function Counter() {
  const [count, setCount] = useState(0);
  useEffect(() => {
    document.title = formatCount(count);
  }, [count]);
  return (
    <button type="button" onClick={() => setCount(count + 1)}>
      {formatCount(count)}
    </button>
  );
}'

run_mutant depcruise-boundary app/src/shared/format.ts "shared-must-not-import-features" 'import { Counter } from "../features/counter/Counter";

export function formatCount(count: number): string {
  return count === 1 ? "1 click" : `${count} clicks`;
}

export function capitalize(text: string): string {
  const first = text.at(0);
  return first === undefined ? "" : first.toUpperCase() + text.slice(1);
}

export const unusedCounter = Counter;
'

run_mutant tsc-strict app/src/features/greeting/Greeting.tsx "error TS2322" 'import { capitalize } from "../../shared/format";

export function Greeting({ name }: { name: string }) {
  const length: string = name.length;
  return <h1>Hello, {capitalize(name)} {length}</h1>;
}'

run_mutant react-compiler app/src/features/greeting/Greeting.tsx "CompileError [Immutability]" 'import { capitalize } from "../../shared/format";

export function Greeting(props: { name: string }) {
  props.name = capitalize(props.name);
  return <h1>Hello, {props.name}</h1>;
}'

# Each missing native binding is hidden in a separate copy.
d="$tmp/missing-bindings"
mkdir -p "$d"
tar -C /work --exclude=./node_modules --exclude=./.git --exclude=./secrets -cf - . | tar -C "$d" -xf -
mkdir -p "$d/node_modules/@oxlint" "$d/node_modules/@rolldown"
for pkg in @oxlint/binding-linux-x64-gnu @rolldown/binding-linux-x64-gnu; do
  ln -s "/work/node_modules/$pkg" "$d/node_modules/$pkg"
done
for pkg in @oxlint/binding-linux-x64-gnu @rolldown/binding-linux-x64-gnu; do
  binding="$d/node_modules/$pkg"
  expect="FAIL native binding missing: $pkg"
  mv "$binding" "$binding.hidden" || exit 1
  hidden=$binding
  out=$(cd "$d" && env -u SF_FACTORY_DIR sh "$here/check.sh" 2>&1); code=$?
  restore_binding
  [ -z "$hidden" ] || exit 1
  echo "== mutant missing-binding $pkg =="
  if [ "$code" -ne 0 ] && echo "$out" | grep -qF -- "$expect"; then
    echo "  CAUGHT exit=$code"
    echo "$out" | grep -F -- "$expect" | sed 's/^/  /'
  else
    echo "  SURVIVED exit=$code (expected failure containing: $expect)"
    echo "$out" | sed 's/^/    /'
    fail=1
  fi
done

[ "$fail" -eq 0 ] && echo "prove-4: ALL MUTANTS CAUGHT" || { echo "prove-4: FAIL"; exit 1; }
