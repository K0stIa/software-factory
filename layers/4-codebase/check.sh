#!/bin/sh
# Layer 4, Codebase: the wrong way does not build.
set -u
APP_DIR="${SF_APP_DIR:-app}"
SRC_DIR="${SF_SRC_DIR:-$APP_DIR/src}"
dist=$(mktemp -d /tmp/sf-dist.XXXXXX)
trap 'rm -rf "$dist"' EXIT

fail=0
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

step "typescript strict" npx tsc -p "$APP_DIR/tsconfig.json"
step "oxlint" npx oxlint --config layers/4-codebase/oxlintrc.json --deny-warnings "$SRC_DIR"
step "dependency-cruiser" npx depcruise --config layers/4-codebase/dependency-cruiser.cjs "$SRC_DIR"
step "react-compiler" env SF_SRC_DIR="$SRC_DIR" node layers/4-codebase/react-compiler-check.mjs
step "vite build" npx vite build "$APP_DIR" --configLoader native --outDir "$dist" --emptyOutDir

[ "$fail" -eq 0 ] && echo "check-4: ALL PASS" || { echo "check-4: FAIL"; exit 1; }
