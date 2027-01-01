#!/bin/sh
set -u
log=$(mktemp) || exit 1
trap 'rm -f "$log"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

node --test --test-reporter=tap 'layers/2-agents/project/test/*.mjs' "$@" >"$log"
rc=$?
cat "$log"
[ "$rc" -eq 0 ] || exit "$rc"
if ! grep -Eq '^# tests [1-9][0-9]*$' "$log"; then
  echo "npm test: no tests found" >&2
  exit 1
fi
