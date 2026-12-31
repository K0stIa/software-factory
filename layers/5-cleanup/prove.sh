#!/bin/sh
# Layer 5 proof: clean head passes, each planted mutant fails check-5 with its own error.
# Mutants live only in a temporary copy under /tmp inside the container.
set -u
here=layers/5-cleanup
tmp=$(mktemp -d /tmp/sf-prove-5.XXXXXX)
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

fresh_copy() {
  mkdir -p "$1"
  tar -C /work --exclude=./node_modules --exclude=./.git -cf - . | tar -C "$1" -xf -
  ln -s /work/node_modules "$1/node_modules"
}

judge() {
  name=$1; expect=$2; code=$3; out=$4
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

# mutant 1: a timer copied into a component
d="$tmp/ast-grep-timer"; fresh_copy "$d"
cat > "$d/app/src/features/counter/Counter.tsx" <<'EOF'
import { useState } from "react";
import { formatCount } from "../../shared/format";

export function Counter() {
  const [count, setCount] = useState(0);
  const tick = () => setInterval(() => setCount(count + 1), 1000);
  return (
    <button type="button" onClick={tick}>
      {formatCount(count)}
    </button>
  );
}
EOF
out=$(cd "$d" && sh "$here/check.sh" 2>&1); code=$?
judge "ast-grep-timer" "no-timers" "$code" "$out"

# mutant 2: a file nobody imports
d="$tmp/knip-unused-file"; fresh_copy "$d"
printf 'export const orphan = 1;\n' > "$d/app/src/shared/orphan.ts"
out=$(cd "$d" && sh "$here/check.sh" 2>&1); code=$?
judge "knip-unused-file" "orphan.ts" "$code" "$out"

# mutant 3: an export nobody uses
d="$tmp/knip-unused-export"; fresh_copy "$d"
printf '\nexport function unusedFormat(n: number): string {\n  return String(n);\n}\n' >> "$d/app/src/shared/format.ts"
out=$(cd "$d" && sh "$here/check.sh" 2>&1); code=$?
judge "knip-unused-export" "unusedFormat" "$code" "$out"

# mutant 4: a dependency nobody imports
d="$tmp/knip-unused-dependency"; fresh_copy "$d"
(cd "$d" && node -e 'const fs=require("fs");const p=JSON.parse(fs.readFileSync("package.json","utf8"));p.devDependencies["left-pad"]="1.3.0";fs.writeFileSync("package.json",JSON.stringify(p,null,2)+"\n")')
out=$(cd "$d" && sh "$here/check.sh" 2>&1); code=$?
judge "knip-unused-dependency" "left-pad" "$code" "$out"

# Each missing native binding is hidden in a separate copy.
d="$tmp/missing-bindings"
mkdir -p "$d"
tar -C /work --exclude=./node_modules --exclude=./.git --exclude=./secrets -cf - . | tar -C "$d" -xf -
mkdir -p "$d/node_modules/@ast-grep"
for pkg in @ast-grep/cli-linux-x64-gnu; do
  ln -s "/work/node_modules/$pkg" "$d/node_modules/$pkg"
done
for pkg in @ast-grep/cli-linux-x64-gnu; do
  binding="$d/node_modules/$pkg"
  expect="FAIL native binding missing: $pkg"
  mv "$binding" "$binding.hidden" || exit 1
  hidden=$binding
  out=$(cd "$d" && env -u SF_FACTORY_DIR sh "$here/check.sh" 2>&1); code=$?
  restore_binding
  [ -z "$hidden" ] || exit 1
  judge "missing-binding $pkg" "$expect" "$code" "$out"
done

[ "$fail" -eq 0 ] && echo "prove-5: ALL MUTANTS CAUGHT" || { echo "prove-5: FAIL"; exit 1; }
