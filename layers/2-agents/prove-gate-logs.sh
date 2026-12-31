#!/bin/sh
# Behavioral proof: the full stdout+stderr of every gate step of every attempt is
# saved, redacted, under <out>/<ticket>/attempt-N/. Mutants: log not written, and
# log written without the step output; both must be CAUGHT.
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

# Markers are built at runtime, so they never appear in the command text.
# Run 1 fails: stdout marker, stderr marker, a fake token after a unicode-escaped newline
# inside JSON, >2400 chars of output. Run 2 passes.
run_case() {
  factory="$1"
  case_dir="$2"
  repo="$case_dir/repo"
  out="$case_dir/out"
  make_repo "$repo"
  node "$factory/layers/2-agents/noodle-gate.mjs" --repo "$repo" --worktree "$repo" --ticket t-log --out "$out" \
    --verify 'printf "OUT_%s\n" MARKER_ONE; printf "ERR_%s\n" MARKER_ONE >&2; printf "{\"text\":\"line\\\\u000a%s\"}\n" "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; i=0; while [ $i -lt 400 ]; do echo "padding line $i 0123456789 0123456789 0123456789"; i=$((i+1)); done; echo "TAIL_%s" | sed "s/%s/MARKER_END/"; exit 3' > "$case_dir/run1.log" 2>&1
  node "$factory/layers/2-agents/noodle-gate.mjs" --repo "$repo" --worktree "$repo" --ticket t-log --out "$out" \
    --verify 'printf "OUT_%s\n" MARKER_TWO' > "$case_dir/run2.log" 2>&1
}

check_logs() {
  t="$1/out/t-log"
  a1=$(ls "$t/attempt-1/"gate-*.log 2>/dev/null | head -n 1)
  a2=$(ls "$t/attempt-2/"gate-*.log 2>/dev/null | head -n 1)
  [ -n "$a1" ] && [ -n "$a2" ] || { echo "missing attempt log"; return 1; }
  [ -z "$(ls "$t/attempt-3" 2>/dev/null)" ] || { echo "unexpected attempt-3"; return 1; }
  grep -q "exit 3 (FAIL)" "$a1" || { echo "attempt-1 exit not recorded"; return 1; }
  grep -q "exit 0 (PASS)" "$a2" || { echo "attempt-2 exit not recorded"; return 1; }
  grep -q "OUT_MARKER_ONE" "$a1" || { echo "stdout marker missing"; return 1; }
  grep -q "ERR_MARKER_ONE" "$a1" || { echo "stderr marker missing"; return 1; }
  grep -q "TAIL_MARKER_END" "$a1" || { echo "tail missing"; return 1; }
  grep -q "padding line 5 " "$a1" || { echo "output beyond tail truncated"; return 1; }
  grep -q "OUT_MARKER_TWO" "$a2" || { echo "attempt-2 stdout marker missing"; return 1; }
  if grep -q "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" "$a1"; then echo "secret not redacted"; return 1; fi
  grep -q 'line' "$a1" || { echo "JSON line missing from attempt log"; return 1; }
  node -e 'const fs=require("fs");const l=fs.readFileSync(process.argv[1],"utf8").split("\n").find((x)=>x.startsWith("{"));const v=JSON.parse(l).text;process.exit(v.includes("\n[REDACTED]")?0:1)' "$a1" || { echo "JSON line not decoded and redacted"; return 1; }
  if ls "$t/attempt-1" | grep -q "AAAAAAAA"; then echo "secret in file name"; return 1; fi
  return 0
}

echo "--- Check: full gate step output is kept per attempt ---"
run_case "$root" "$tmp/head"
if why=$(check_logs "$tmp/head"); then
  echo "  PASS head: attempt-1 (FAIL, stdout+stderr+tail) and attempt-2 (PASS) logs kept, JSON secret redacted"
else
  echo "  FAIL head: $why"; find "$tmp/head/out" -type f | sed 's/^/    /'; fail=1
fi

make_mutant() {
  mkdir -p "$tmp/$1"
  cp -a "$root/layers" "$tmp/$1/layers"
  ln -s "$root/node_modules" "$tmp/$1/node_modules" 2>/dev/null || true
}

make_mutant mut-nowrite
mp="$tmp/mut-nowrite/layers/2-agents/noodle-gate.mjs"
sed -i 's/^    writeGateStepLog(attemptDir, g, loggedResults.length - 1);$/    void 0;/' "$mp"
if ! grep -q '^    void 0;$' "$mp"; then
  echo "  SURVIVED mutant gate-log-not-written: mutant replacement did not apply"; fail=1
else
  run_case "$tmp/mut-nowrite" "$tmp/mut1"
  if check_logs "$tmp/mut1" >/dev/null; then
    echo "  SURVIVED mutant gate-log-not-written: checks pass although the write was removed"; fail=1
  else
    echo "  CAUGHT mutant gate-log-not-written: $(check_logs "$tmp/mut1")"
  fi
fi

make_mutant mut-nooutput
mp="$tmp/mut-nooutput/layers/2-agents/noodle-gate.mjs"
sed -i 's/redactDeep(head + String(g.output ?? ""))/redactDeep(head)/' "$mp"
if ! grep -q 'redactDeep(head) + String.fromCharCode(10));' "$mp"; then
  echo "  SURVIVED mutant gate-log-without-output: mutant replacement did not apply"; fail=1
else
  run_case "$tmp/mut-nooutput" "$tmp/mut2"
  if check_logs "$tmp/mut2" >/dev/null; then
    echo "  SURVIVED mutant gate-log-without-output: checks pass although step output was dropped"; fail=1
  else
    echo "  CAUGHT mutant gate-log-without-output: $(check_logs "$tmp/mut2")"
  fi
fi

echo "--- Check: kept Codex raw ndjson is redacted, including tokens after an escaped newline ---"
GO_BIN="${GO_BIN:-$(command -v go || echo "$HOME/.local/go/bin/go")}"
if (cd noodle && "$GO_BIN" test . -run TestRedactRawSecretsFindsTokenAfterEscapedNewline -count=1) > "$tmp/raw-head.log" 2>&1; then
  echo "  PASS head: Codex raw redaction test passes"
else
  echo "  FAIL head: Codex raw redaction test failed"; sed 's/^/    /' "$tmp/raw-head.log"; fail=1
fi
mkdir -p "$tmp/mut-textraw"
cp -a "$root/noodle" "$tmp/mut-textraw/noodle"
python3 - "$tmp/mut-textraw/noodle/cmd_dispatch.go" << 'PYEOF'
import sys
p = sys.argv[1]
lines = open(p).read().split("\n")
hits = [i for i, l in enumerate(lines) if l.strip() == "var v any"]
assert len(hits) == 1
i = hits[0]
indent = lines[i][: len(lines[i]) - len(lines[i].lstrip("\t"))]
lines.insert(i + 1, indent + "lines[i] = redactRawText(line); continue")
open(p, "w").write("\n".join(lines))
PYEOF
if ! grep -q 'lines\[i\] = redactRawText(line); continue' "$tmp/mut-textraw/noodle/cmd_dispatch.go"; then
  echo "  SURVIVED mutant codex-raw-text-redaction: mutant replacement did not apply"; fail=1
elif (cd "$tmp/mut-textraw/noodle" && "$GO_BIN" test . -run TestRedactRawSecretsFindsTokenAfterEscapedNewline -count=1) > "$tmp/raw-mut.log" 2>&1; then
  echo "  SURVIVED mutant codex-raw-text-redaction: test passed with plain text redaction"; fail=1
elif grep -q "secret not redacted" "$tmp/raw-mut.log"; then
  echo "  CAUGHT mutant codex-raw-text-redaction: token after escaped newline survived plain text redaction"
else
  echo "  SURVIVED mutant codex-raw-text-redaction: mutant failed without the expected assertion"; sed 's/^/    /' "$tmp/raw-mut.log"; fail=1
fi

make_mutant mut-plainredact
mp="$tmp/mut-plainredact/layers/2-agents/noodle-gate.mjs"
python3 - "$mp" << 'PYEOF'
import sys
p = sys.argv[1]
s = open(p).read()
old = "fs.writeFileSync(path.join(dir, gateStepFileName(g, i)), redactDeep("
assert old in s
s = s.replace(old, "fs.writeFileSync(path.join(dir, gateStepFileName(g, i)), redactSecrets(")
open(p, "w").write(s)
PYEOF
run_case "$tmp/mut-plainredact" "$tmp/mut3"
if check_logs "$tmp/mut3" >/dev/null; then
  echo "  SURVIVED mutant gate-log-plain-redaction: checks pass with plain redaction"; fail=1
else
  echo "  CAUGHT mutant gate-log-plain-redaction: $(check_logs "$tmp/mut3")"
fi

echo "--- Check: driver spec acceptance keeps full command output per check ---"
run_acceptance() {
  factory="$1"
  case_dir="$2"
  repo="$case_dir/repo"
  mkdir -p "$case_dir/q"
  make_repo "$repo"
  echo '{"id":"noop","outcome":"x","constraints":["c"],"verify":["true"],"budgetUsd":0.1}' > "$case_dir/q/001.json"
  printf '%s\n' '{"items":[{"id":"cmd-fails","kind":"command","run":"i=0; while [ $i -lt 300 ]; do echo acc-line-$i; i=$((i+1)); done; echo ACC_ERR_%s | sed s/%s/ROOTCAUSE/ >&2; exit 4"}]}' > "$case_dir/checklist.json"
  node "$factory/layers/2-agents/noodle-run.mjs" --queue "$case_dir/q" --repo "$repo" --out "$case_dir/out" --acceptance --acceptance-checklist "$case_dir/checklist.json" --acceptance-rounds 0 > "$case_dir/run.log" 2>&1
  node "$factory/layers/2-agents/noodle-run.mjs" --queue "$case_dir/q" --repo "$repo" --out "$case_dir/out" --acceptance --acceptance-checklist "$case_dir/checklist.json" --acceptance-rounds 0 > "$case_dir/run2.log" 2>&1
}

check_acceptance() {
  a="$1/out/acceptance"
  l1=$(ls "$a/attempt-1/"gate-*acceptance*.log 2>/dev/null | head -n 1)
  l2=$(ls "$a/attempt-2/"gate-*acceptance*.log 2>/dev/null | head -n 1)
  [ -n "$l1" ] && [ -n "$l2" ] || { echo "missing acceptance attempt log"; return 1; }
  grep -q "exit 4 (FAIL)" "$l1" || { echo "acceptance exit not recorded"; return 1; }
  grep -q "ACC_ERR_ROOTCAUSE" "$l1" || { echo "acceptance stderr missing"; return 1; }
  grep -q "acc-line-5$" "$l1" || { echo "acceptance stdout beyond 200 chars missing"; return 1; }
  grep -q "acc-line-299" "$l1" || { echo "acceptance stdout tail missing"; return 1; }
  return 0
}

run_acceptance "$root" "$tmp/acc-head"
if why=$(check_acceptance "$tmp/acc-head"); then
  echo "  PASS head: acceptance attempt-1 and attempt-2 logs keep full stdout+stderr and exit code"
else
  echo "  FAIL head: $why"; find "$tmp/acc-head/out" -type f | sed 's/^/    /'; fail=1
fi

mkdir -p "$tmp/mut-acc"
cp -a "$root/layers" "$tmp/mut-acc/layers"
ln -s "$root/node_modules" "$tmp/mut-acc/node_modules" 2>/dev/null || true
mp="$tmp/mut-acc/layers/2-agents/noodle-run.mjs"
sed -i 's/logRun(runGateContainer(repo, outDir, cmd, "acc" + (++accIdx)/runGateContainer(repo, outDir, cmd, "acc" + (++accIdx)/; s/"acceptance", { external, playwrightCacheDir, timeoutMs }), "acceptance: " + cmd)/"acceptance", { external, playwrightCacheDir, timeoutMs })/' "$mp"
if grep -q 'logRun(runGateContainer(repo, outDir' "$mp"; then
  echo "  SURVIVED mutant acceptance-log-not-written: mutant replacement did not apply"; fail=1
else
  run_acceptance "$tmp/mut-acc" "$tmp/acc-mut"
  if check_acceptance "$tmp/acc-mut" >/dev/null; then
    echo "  SURVIVED mutant acceptance-log-not-written: checks pass although acceptance output was not logged"; fail=1
  else
    echo "  CAUGHT mutant acceptance-log-not-written: $(check_acceptance "$tmp/acc-mut")"
  fi
fi
exit $fail
