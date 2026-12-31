#!/bin/sh
# Layer 4, Codebase: the wrong way does not build.
set -u
FACTORY_DIR="${SF_FACTORY_DIR:-$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)}"
PATH="./node_modules/.bin:$FACTORY_DIR/node_modules/.bin:$PATH"
export PATH

APP_DIR="${SF_APP_DIR:-app}"
SRC_DIR="${SF_SRC_DIR:-$APP_DIR/src}"

if [ -n "${SF_OXLINT_CONFIG:-}" ]; then
  OXLINT_CFG="$SF_OXLINT_CONFIG"
elif [ -f "oxlintrc.json" ]; then
  OXLINT_CFG="oxlintrc.json"
else
  OXLINT_CFG="$FACTORY_DIR/layers/4-codebase/oxlintrc.json"
fi

if [ -n "${SF_DEPCRUISE_CONFIG:-}" ]; then
  DEPCRUISE_CFG="$SF_DEPCRUISE_CONFIG"
elif [ -f "dependency-cruiser.cjs" ]; then
  DEPCRUISE_CFG="dependency-cruiser.cjs"
else
  DEPCRUISE_CFG="$FACTORY_DIR/layers/4-codebase/dependency-cruiser.cjs"
fi

dist=$(mktemp -d /tmp/sf-dist.XXXXXX)
trap 'rm -rf "$dist"' EXIT

fail=0
# Mitigation, not a root-cause fix: npm ci has occasionally exited 0 without the glibc
# native bindings. Name the missing package instead of a generic native-binding error.
for pkg in @oxlint/binding-linux-x64-gnu @rolldown/binding-linux-x64-gnu; do
  if [ -d "$FACTORY_DIR/node_modules/$pkg" ] || [ -d "node_modules/$pkg" ]; then
    echo "PASS native binding $pkg"
  else
    echo "FAIL native binding missing: $pkg (rerun npm ci in the factory container)"
    fail=1
  fi
done
step() {
  name=$1; shift
  out=$("$@" 2>&1); code=$?
  if [ "$code" -eq 0 ]; then
    echo "PASS $name"
  else
    echo "FAIL $name (exit $code)"
    echo "$out" | sed 's/^/    /'
    fail=1
  fi
}

step "typescript strict" tsc -p "$APP_DIR/tsconfig.json"
step "oxlint" oxlint --config "$OXLINT_CFG" --deny-warnings "$SRC_DIR"
step "dependency-cruiser" depcruise --config "$DEPCRUISE_CFG" "$SRC_DIR"
step "react-compiler" env SF_SRC_DIR="$SRC_DIR" node "$FACTORY_DIR/layers/4-codebase/react-compiler-check.mjs"
step "vite build" vite build "$APP_DIR" --configLoader native --outDir "$dist" --emptyOutDir

[ "$fail" -eq 0 ] && echo "check-4: ALL PASS" || { echo "check-4: FAIL"; exit 1; }
