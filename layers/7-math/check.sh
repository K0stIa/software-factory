#!/bin/sh
set -eu

RUN_MATH="podman run --rm --network sf --userns keep-id --user 1000:1000 -v $PWD:/work:ro,Z -w /work localhost/sf-math:local"

echo "[1/3] TLA+ (TLC): TicketLifecycle"
$RUN_MATH tlc -workers auto -metadir /tmp/tlc-meta   -config layers/7-math/tla/TicketLifecycle.cfg   layers/7-math/tla/TicketLifecycle.tla

echo "[2/3] Lean 4: Budget.lean + ledger.mjs equivalence"
$RUN_MATH sh -eu -c '
  if grep -Eq "(^|[^A-Za-z0-9_])(sorry|axiom)([^A-Za-z0-9_]|$)" layers/7-math/lean/Budget.lean; then
    echo "FAIL: sorry or axiom found in Budget.lean"
    exit 1
  fi
  lean layers/7-math/lean/Budget.lean
  echo "PASS lean Budget.lean (verified, 0 sorry, 0 custom axioms)"
  node layers/7-math/lean/check-equiv.mjs
'

echo "[3/3] Bombadil: property-based UI exploration"
podman compose -f compose.yaml exec -T factory   node layers/7-math/bombadil/run-bombadil.mjs 8s

echo "check-7: ALL PASS"
