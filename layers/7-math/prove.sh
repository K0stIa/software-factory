#!/bin/sh
set -eu

RUN_MATH="podman run --rm --network sf --userns keep-id --user 1000:1000 -v $PWD:/work:ro,Z -w /work localhost/sf-math:local"

echo "[mutant 1/4] TLA+: Dispatch without budget cap guard"
$RUN_MATH sh -eu -c '
  tmp=$(mktemp -d /tmp/sf-tla-m1.XXXXXX)
  trap "rm -rf $tmp" EXIT
  cp layers/7-math/tla/TicketLifecycle.tla layers/7-math/tla/TicketLifecycle.cfg "$tmp/"
  sed -i "/spent + Cost <= Cap/d" "$tmp/TicketLifecycle.tla"
  if tlc -workers 1 -metadir "$tmp/meta" -config "$tmp/TicketLifecycle.cfg" "$tmp/TicketLifecycle.tla" >"$tmp/out.txt" 2>&1; then
    echo "FAIL: TLA+ budget mutant survived"
    exit 1
  fi
  grep -q "Invariant BudgetNeverExceeded is violated" "$tmp/out.txt"
  echo "CAUGHT TLA+ budget mutant:"
  grep -A 18 "Invariant BudgetNeverExceeded is violated" "$tmp/out.txt" | head -n 20
'

echo "[mutant 2/4] TLA+: MarkDone without gatesPassed guard"
$RUN_MATH sh -eu -c '
  tmp=$(mktemp -d /tmp/sf-tla-m2.XXXXXX)
  trap "rm -rf $tmp" EXIT
  cp layers/7-math/tla/TicketLifecycle.tla layers/7-math/tla/TicketLifecycle.cfg "$tmp/"
  guard=$(grep -n -x -F "  /\ gatesPassed[t] = TRUE" "$tmp/TicketLifecycle.tla" | cut -d: -f1)
  test "$(echo "$guard" | wc -l)" -eq 1
  sed -i "${guard}d" "$tmp/TicketLifecycle.tla"
  grep -q -x -F "DoneRequiresGates == \A t \in Tickets : status[t] = \"done\" => gatesPassed[t] = TRUE" "$tmp/TicketLifecycle.tla"
  if tlc -workers 1 -metadir "$tmp/meta" -config "$tmp/TicketLifecycle.cfg" "$tmp/TicketLifecycle.tla" >"$tmp/out.txt" 2>&1; then
    echo "FAIL: TLA+ gates mutant survived"
    exit 1
  fi
  grep -q "Invariant DoneRequiresGates is violated" "$tmp/out.txt"
  echo "CAUGHT TLA+ gates mutant:"
  grep -A 22 "Invariant DoneRequiresGates is violated" "$tmp/out.txt" | head -n 24
'

echo "[mutant 3/4] Lean 4: canDispatch weakens spent + est <= cap to spent <= cap"
$RUN_MATH sh -eu -c '
  tmp=$(mktemp -d /tmp/sf-lean-m.XXXXXX)
  trap "rm -rf $tmp" EXIT
  cp layers/7-math/lean/Budget.lean "$tmp/Budget.lean"
  sed -i "s/spent + est <= cap/spent <= cap/" "$tmp/Budget.lean"
  if lean "$tmp/Budget.lean" >"$tmp/out.txt" 2>&1; then
    echo "FAIL: Lean budget mutant survived"
    exit 1
  fi
  echo "CAUGHT Lean budget mutant:"
  head -n 15 "$tmp/out.txt"
'

echo "[mutant 4/5] Bombadil: planted UI bug in isolated temp copy of formatCount (renders 1 clicks)"
podman compose -f compose.yaml exec -T factory sh -eu -c '
  tmp=$(mktemp -d /tmp/sf-bomb-m.XXXXXX)
  trap "rm -rf $tmp" EXIT
  ln -s "$PWD/node_modules" "$tmp/node_modules"
  cp -r app "$tmp/app"
  sed -i "s/count === 1/false/" "$tmp/app/src/shared/format.ts"
  if node layers/7-math/bombadil/run-bombadil.mjs 10s layers/7-math/bombadil/spec.ts --app-dir "$tmp/app" >"$tmp/out.txt" 2>&1; then
    echo "FAIL: Bombadil UI mutant survived"
    cat "$tmp/out.txt"
    exit 1
  fi
  grep -q "counterFormatValid was violated" "$tmp/out.txt"
  echo "CAUGHT Bombadil UI mutant:"
  grep -A 5 "counterFormatValid was violated" "$tmp/out.txt" || tail -n 10 "$tmp/out.txt"
'


echo "[mutant 5/5] TLA+: Dispatch without the Plan guard (ticket dispatched before the lead plan)"
$RUN_MATH sh -eu -c '
  tmp=$(mktemp -d /tmp/sf-tla-m5.XXXXXX)
  trap "rm -rf $tmp" EXIT
  cp layers/7-math/tla/TicketLifecycle.tla layers/7-math/tla/TicketLifecycle.cfg "$tmp/"
  guard=$(grep -n -x -F "  /\ planned" "$tmp/TicketLifecycle.tla" | cut -d: -f1)
  test "$(echo "$guard" | wc -l)" -eq 1
  sed -i "${guard}d" "$tmp/TicketLifecycle.tla"
  if tlc -workers 1 -metadir "$tmp/meta" -config "$tmp/TicketLifecycle.cfg" "$tmp/TicketLifecycle.tla" >"$tmp/out.txt" 2>&1; then
    echo "FAIL: TLA+ plan mutant survived"
    exit 1
  fi
  grep -q "Invariant DispatchRequiresPlan is violated" "$tmp/out.txt"
  echo "CAUGHT TLA+ plan mutant:"
  grep -A 12 "Invariant DispatchRequiresPlan is violated" "$tmp/out.txt" | head -n 14
'

echo "[mutant 6/6] TLA+: Dispatch on host runtime instead of podman"
$RUN_MATH sh -eu -c '
  tmp=$(mktemp -d /tmp/sf-tla-m6.XXXXXX)
  trap "rm -rf $tmp" EXIT
  cp layers/7-math/tla/TicketLifecycle.tla layers/7-math/tla/TicketLifecycle.cfg "$tmp/"
  sed -i "s/\"podman\"/\"host\"/" "$tmp/TicketLifecycle.tla"
  if tlc -workers 1 -metadir "$tmp/meta" -config "$tmp/TicketLifecycle.cfg" "$tmp/TicketLifecycle.tla" >"$tmp/out.txt" 2>&1; then
    echo "FAIL: TLA+ host-runtime mutant survived"
    exit 1
  fi
  grep -q "Invariant NoHostExecution is violated" "$tmp/out.txt"
  echo "CAUGHT TLA+ host-runtime mutant:"
  grep -A 10 "Invariant NoHostExecution is violated" "$tmp/out.txt" | head -n 12
'

echo "prove-7: ALL MUTANTS CAUGHT"
