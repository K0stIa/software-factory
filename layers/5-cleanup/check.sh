#!/bin/sh
# Layer 5, Cleanup: banned patterns and unused code do not pass.
set -u
FACTORY_DIR="${SF_FACTORY_DIR:-$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)}"
PATH="./node_modules/.bin:$FACTORY_DIR/node_modules/.bin:$PATH"
export PATH

SRC_DIR="${SF_SRC_DIR:-app/src}"

if [ -n "${SF_SG_CONFIG:-}" ]; then
  SG_CFG="$SF_SG_CONFIG"
elif [ -f "sgconfig.yml" ]; then
  SG_CFG="sgconfig.yml"
else
  SG_CFG="$FACTORY_DIR/layers/5-cleanup/sgconfig.yml"
fi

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

step "ast-grep" ast-grep scan --config "$SG_CFG" "$SRC_DIR"
step "knip" knip --no-config-hints

[ "$fail" -eq 0 ] && echo "check-5: ALL PASS" || { echo "check-5: FAIL"; exit 1; }
