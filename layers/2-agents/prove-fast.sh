#!/bin/sh
# Isolated regression checks for prove.sh --fast. Usage: sh layers/2-agents/prove-fast.sh "$tmp"
set -eu
src=$(CDPATH= cd -- "$(dirname "$0")" && pwd)/prove.sh
root=$(mktemp -d "$1/fast-regression.XXXXXX")
cleanup() {
  if [ -f "$root/outside" ]; then
    while IFS= read -r d; do
      case "$d" in /tmp/sf-prove-2.*|/dev/shm/sf-prove-2.*) rm -rf "$d" ;; esac
    done < "$root/outside"
  fi
  rm -rf "$root"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR SF_PROVE_TMPDIR PROVE_MODE
export HOME="$root" SF_PROVE_NO_NPM_CACHE=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export TEST_ROOT="$root"
mkdir -p "$root/bin" "$root/repo/layers/2-agents" "$root/repo/noodle/dispatcher"
TEST_MKTEMP=$(command -v mktemp)
TEST_REAL_DF=$(command -v df)
export TEST_MKTEMP TEST_REAL_DF

cat > "$root/bin/mktemp" <<'SH'
#!/bin/sh
d=$("$TEST_MKTEMP" "$@") || exit 1
echo "$d" > "$TEST_ROOT/scratch"
case "$d" in "$TEST_ROOT"/*) ;; *) echo "$d" >> "$TEST_ROOT/outside" ;; esac
echo "$d"
SH
cat > "$root/bin/df" <<'SH'
#!/bin/sh
if [ -n "${TEST_DF:-}" ]; then
  echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'
  echo "tmpfs 2000000 0 $TEST_DF 0% /dev/shm"
else
  exec "$TEST_REAL_DF" "$@"
fi
SH
cat > "$root/bin/node" <<'SH'
#!/bin/sh
case " $* " in
  *" --no-such-flag "*) echo 'no such flag'; exit 2 ;;
esac
if [ "${1:-}" = --input-type=module ] && [ "${2:-}" = - ]; then cat >/dev/null; fi
case " $* " in
  *"/head "*)
    [ -z "${TEST_CHANGE:-}" ] || echo changed >> README.md
    if [ -n "${TEST_SIGNAL:-}" ]; then
      kill "-$TEST_SIGNAL" "$PPID"
      exit 1
    fi
    [ -z "${TEST_HEAD_FAIL:-}" ] || exit 1
    exit 0 ;;
esac
exit 1
SH
for c in go podman sleep; do printf '#!/bin/sh\nexit 1\n' > "$root/bin/$c"; done
chmod +x "$root/bin/"*
export PATH="$root/bin:$PATH"

cd "$root/repo"
g() { git -c user.name=t -c user.email=t@t -c core.hooksPath=/dev/null -c commit.gpgsign=false "$@"; }
cp "$src" layers/2-agents/prove.sh
: > layers/2-agents/noodle-run.mjs
echo readme > README.md
echo 'package dispatcher' > noodle/dispatcher/a.go
g init -q -b main
g add -A
g commit -q -m base
base=$(git rev-parse HEAD)
stamp=.git/sf-prove-2.full-pass

reset() {
  g reset -q --hard "$base"
  g clean -qfd
  g update-ref refs/remotes/origin/main "$base"
  rm -f "$stamp"
}
bad() {
  echo "prove-fast: FAIL: $1" >&2
  [ ! -f "$root/out" ] || cat "$root/out" >&2
  exit 1
}
runp() {
  want=$1; text=$2; shift 2
  code=0
  sh layers/2-agents/prove.sh "$@" > "$root/out" 2>&1 || code=$?
  [ "$code" -eq "$want" ] || bad "$*: expected exit $want, got $code"
  grep -qF -- "$text" "$root/out" || bad "$*: expected output: $text"
}
fingerprint() {
  { git rev-parse HEAD; git ls-files -co --exclude-standard -z | sort -z | xargs -0 -r sha256sum; } | sha256sum | cut -d' ' -f1
}

export SF_PROVE_TMPDIR="$root" TEST_HEAD_FAIL=1

# 1. Missing base, unrelated base, and a rename out of noodle/ => all checks.
reset
echo invalid > noodle/dispatcher/zz_broken.go
g add -A
g commit -q -m broken
echo docs >> README.md
g update-ref -d refs/remotes/origin/main
runp 1 'prove-2 fast: scope=all' --fast
unrelated=$(g commit-tree 'HEAD^{tree}' -m unrelated)
g update-ref refs/remotes/origin/main "$unrelated"
runp 1 'prove-2 fast: scope=all' --fast

reset
mkdir docs
g mv noodle/dispatcher/a.go docs/a.go
g commit -q -m move
runp 1 'prove-2 fast: scope=all' --fast

# Positive controls.
reset
echo docs >> README.md
(TEST_HEAD_FAIL=; runp 0 'prove-2 fast: PASS head' --fast)
reset
echo '// change' >> noodle/dispatcher/a.go
runp 1 'prove-2 fast: scope=all' --fast

# 2. Layer-2 scope skips only noodle-core sections.
reset
echo '// change' >> layers/2-agents/noodle-run.mjs
(TEST_HEAD_FAIL=; runp 1 'SURVIVED mutant unknown-flag' --fast)
grep -qF 'prove-2 fast: scope=layer2' "$root/out" || bad 'expected layer2 scope'
grep -qF -- '--- Check: optional parallel worker forks' "$root/out" || bad 'forks check skipped'
if grep -qF -- '--- Mutant (noodle-core)' "$root/out"; then bad 'noodle-core checks were not skipped'; fi

# 3. Early full failure invalidates the previous pass.
reset
fingerprint > "$stamp"
runp 0 'prove-2 fast: PASS cached' --fast
runp 1 'PROVE FAIL: clean head does not pass' --full
[ ! -e "$stamp" ] || bad 'early full failure left a pass stamp'
runp 1 'prove-2 fast: scope=all' --fast

# Keep the real entry and final-result logic, omitting the expensive checks between them.
reset
awk '/^# Final result of prove-2$/ { tail=1 }
     tail { print > (ENVIRON["TEST_ROOT"] "/tail"); next }
     /^echo "== mutant bad-worker-gate-fail =="$/ { skip=1; next }
     !skip { print }' "$src" > layers/2-agents/prove.sh
cat "$root/tail" >> layers/2-agents/prove.sh
sh -n layers/2-agents/prove.sh
before=$(fingerprint)
(TEST_HEAD_FAIL=; TEST_CHANGE=1; export TEST_CHANGE; runp 0 'prove-2: ALL MUTANTS CAUGHT' --full)
[ "$(cat "$stamp")" = "$before" ] || bad 'stamp does not record the inputs before the tests'
rm -f "$stamp"
g checkout -q -- README.md
echo '// change' >> noodle/dispatcher/a.go
(TEST_HEAD_FAIL=; runp 0 'prove-2: ALL MUTANTS CAUGHT' --fast)
[ ! -e "$stamp" ] || bad 'fast run wrote a full-pass stamp'
reset

# 4. Insufficient or unknown tmpfs space falls back to disk.
if [ -d /dev/shm ] && [ -w /dev/shm ]; then
  for free in 1024 unavailable 614400; do
    reset
    echo docs >> README.md
    (unset SF_PROVE_TMPDIR; TEST_DF=$free; export TEST_DF; TEST_HEAD_FAIL=; runp 0 'prove-2 fast: PASS head' --fast)
    d=$(cat "$root/scratch")
    if [ "$free" = 614400 ]; then want=/dev/shm/; else want=/tmp/; fi
    case "$d" in "$want"sf-prove-2.*) ;; *) bad "free space $free: unexpected scratch directory $d" ;; esac
    [ ! -e "$d" ] || bad "scratch directory left: $d"
  done
fi

# 5. Signals remove the scratch directory.
for sig in INT:130 TERM:143 HUP:129; do
  reset
  echo docs >> README.md
  (TEST_SIGNAL=${sig%%:*}; export TEST_SIGNAL; runp "${sig##*:}" 'prove-2 fast: scope=head' --fast)
  d=$(cat "$root/scratch")
  [ ! -e "$d" ] || bad "$sig left scratch directory: $d"
done
