#!/bin/sh
# Behavioral proof: every gate step of every gate run is saved, redacted, under
# <out>/<ticket>/attempt-N/. Mutant: the log write is removed; the check must fail.
set -u
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail=0

make_repo() {
  mkdir -p "$1"
  git -C "$1" init -q
  git -C "$1" config user.email sf@localhost
  git -C "$1" config user.name sf
  echo base > "$1/a.txt"
  git -C "$1" add -A
  git -C "$1" commit -qm base
  echo changed >> "$1/a.txt"
}

# Run the gate twice on the same ticket: attempt-1 fails, attempt-2 passes.
run_case() {
  factory="$1"
  case_dir="$2"
  repo="$case_dir/repo"
  out="$case_dir/out"
  make_repo "$repo"
  node "$factory/layers/2-agents/noodle-gate.mjs" --repo "$repo" --worktree "$repo" --ticket t-log --out "$out" \
    --verify "echo GATE_STEP_ONE_MARKER; echo 123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA; exit 3" > "$case_dir/run1.log" 2>&1
  node "$factory/layers/2-agents/noodle-gate.mjs" --repo "$repo" --worktree "$repo" --ticket t-log --out "$out" \
    --verify "echo GATE_STEP_TWO_MARKER" > "$case_dir/run2.log" 2>&1
}

check_logs() {
  out="$1/out/t-log"
  [ -f "$out/attempt-1/gate-01-echo-GATE_STEP_ONE_MARKER-echo-123456789-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA-exit-3.log" ] || ls "$out/attempt-1" >/dev/null 2>&1 || return 1
  grep -rq "GATE_STEP_ONE_MARKER" "$out/attempt-1/" 2>/dev/null || return 1
  grep -rq "GATE_STEP_TWO_MARKER" "$out/attempt-2/" 2>/dev/null || return 1
  if grep -rq "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" "$out/attempt-1/" 2>/dev/null; then return 1; fi
  return 0
}

echo "--- Check: gate step output is kept per attempt ---"
run_case "$root" "$tmp/head"
if check_logs "$tmp/head"; then
  echo "  PASS head: attempt-1 and attempt-2 gate logs kept, secret redacted"
  ls "$tmp/head/out/t-log"/attempt-* | sed 's/^/    /'
else
  echo "  FAIL head: gate logs missing or not redacted"; find "$tmp/head/out" -type f | sed 's/^/    /'; fail=1
fi

mkdir -p "$tmp/mutant"
cp -a "$root/layers" "$tmp/mutant/layers"
ln -s "$root/node_modules" "$tmp/mutant/node_modules" 2>/dev/null || true
mp="$tmp/mutant/layers/2-agents/noodle-gate.mjs"
sed -i 's/^  const attemptDir = writeGateStepLogs(/  const attemptDir = null \&\& writeGateStepLogs(/' "$mp"
if ! grep -q 'const attemptDir = null && writeGateStepLogs(' "$mp"; then
  echo "  SURVIVED mutant gate-log-not-written: mutant replacement did not apply"; fail=1
else
  run_case "$tmp/mutant" "$tmp/mut"
  if check_logs "$tmp/mut"; then
    echo "  SURVIVED mutant gate-log-not-written: logs exist although the write was removed"; fail=1
  else
    echo "  CAUGHT mutant gate-log-not-written: no attempt-N gate log in the out dir"
  fi
fi
exit $fail
