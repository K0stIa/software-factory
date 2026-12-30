#!/bin/sh
# Layer 5, Cleanup: banned patterns and unused code do not pass.
set -u
SRC_DIR="${SF_SRC_DIR:-app/src}"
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

step "ast-grep" npx ast-grep scan --config layers/5-cleanup/sgconfig.yml "$SRC_DIR"
step "knip" npx knip --no-config-hints

[ "$fail" -eq 0 ] && echo "check-5: ALL PASS" || { echo "check-5: FAIL"; exit 1; }
