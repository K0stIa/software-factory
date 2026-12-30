#!/bin/sh
# Layer 4, Codebase: the wrong way does not build.
set -u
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

step "typescript strict" npx tsc -p app/tsconfig.json
step "oxlint" npx oxlint --config layers/4-codebase/oxlintrc.json --deny-warnings app/src
step "dependency-cruiser" npx depcruise --config layers/4-codebase/dependency-cruiser.cjs app/src
step "react-compiler" node layers/4-codebase/react-compiler-check.mjs
step "vite build" npx vite build app --configLoader native --outDir /tmp/sf-dist --emptyOutDir

[ "$fail" -eq 0 ] && echo "check-4: ALL PASS" || { echo "check-4: FAIL"; exit 1; }
