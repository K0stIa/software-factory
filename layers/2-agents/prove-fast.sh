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
export TEST_ORIGINAL_PATH="$PATH"
mkdir -p "$root/bin" "$root/repo/layers/2-agents" "$root/repo/noodle/dispatcher"
TEST_MKTEMP=$(command -v mktemp)
TEST_REAL_DF=$(command -v df)
export TEST_MKTEMP TEST_REAL_DF

cat > "$root/bin/mktemp" <<'SH'
#!/bin/sh
case "${TEST_MKTEMP_FAIL:-}:${2:-}" in
  first:*|fallback:/tmp/*)
    echo "mktemp: simulated failure" >&2
    exit 1 ;;
esac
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
echo "$TMPDIR" > "$TEST_ROOT/child-tmpdir"
echo "${GOCACHE-<unset>}" > "$TEST_ROOT/child-gocache"
case " $* " in
  *" --no-such-flag "*) echo 'no such flag'; exit 2 ;;
esac
if [ "${1:-}" = --input-type=module ] && [ "${2:-}" = - ]; then cat >/dev/null; fi
case " $* " in
  *"/head "*)
    [ -z "${TEST_CHANGE:-}" ] || echo changed >> README.md
    if [ -n "${TEST_SIGNAL:-}" ]; then
      : > "$TEST_ROOT/ready"
      exec /bin/sleep 30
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
printf 'build-noodle:\n\t@true\n' > Makefile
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

# 2. Layer-2 changes run every check, including both checks from the r2 reproduction.
reset
echo '// "podman"' >> layers/2-agents/noodle-run.mjs
echo 'throw new Error("dispatch canceled");' > layers/2-agents/prove-dispatch-cancel.mjs
(TEST_HEAD_FAIL=; runp 1 'SURVIVED mutant unknown-flag' --fast)
grep -qF 'prove-2 fast: scope=all' "$root/out" || bad 'expected all checks for a layer-2 change'
for text in '--- Mutant (noodle-core)' 'SURVIVED mutant parallel-podman-dispatch' 'FAIL canceled dispatch cleanup' '--- Check: optional parallel worker forks'; do
  grep -qF -- "$text" "$root/out" || bad "layer-2 change skipped check: $text"
done
[ ! -e "$stamp" ] || bad 'failed layer-2 run wrote a pass stamp'

# 3. Early full failure invalidates the previous pass.
reset
fingerprint > "$stamp"
runp 0 'prove-2 fast: PASS cached' --fast
runp 1 'PROVE FAIL: clean head does not pass' --full
[ ! -e "$stamp" ] || bad 'early full failure left a pass stamp'
runp 1 'prove-2 fast: scope=all' --fast

# Keep the real entry, final checks and final-result logic, omitting the expensive checks between them.
reset
awk '/^# Isolated regression checks for fast mode/ { tail=1 }
     tail { print > (ENVIRON["TEST_ROOT"] "/tail"); next }
     /^echo "== mutant bad-worker-gate-fail =="$/ { skip=1; next }
     !skip { print }' "$src" > layers/2-agents/prove.sh
cat "$root/tail" >> layers/2-agents/prove.sh
sh -n layers/2-agents/prove.sh
cat > layers/2-agents/prove-fast.sh <<'STUB'
if [ -n "${TEST_REGRESSION_FAIL:-}" ]; then echo 'stub regression failure'; exit 1; fi
exit 0
STUB
# Make the reduced fixture the comparison base so later changes determine the scope.
g add -A
g commit -q -m reduced-fixture
g update-ref refs/remotes/origin/main HEAD
before=$(fingerprint)
(TEST_HEAD_FAIL=; TEST_CHANGE=1; export TEST_CHANGE; runp 0 'prove-2: ALL MUTANTS CAUGHT' --full)
[ "$(cat "$stamp")" = "$before" ] || bad 'stamp does not record the inputs before the tests'
rm -f "$stamp"
g checkout -q -- README.md
echo '// change' >> noodle/dispatcher/a.go
(TEST_HEAD_FAIL=; runp 0 'prove-2: ALL MUTANTS CAUGHT' --fast)
[ ! -e "$stamp" ] || bad 'fast run wrote a full-pass stamp'

# Only a successful full run writes a pass stamp.
g checkout -q -- noodle/dispatcher/a.go
(TEST_HEAD_FAIL=1; runp 1 'PROVE FAIL: clean head does not pass' --full)
[ ! -e "$stamp" ] || bad 'failed full run wrote a pass stamp'
(TEST_HEAD_FAIL=; TEST_REGRESSION_FAIL=1; export TEST_REGRESSION_FAIL; runp 1 'FAIL fast-mode regression checks' --full)
grep -qF 'stub regression failure' "$root/out" || bad 'regression failure output missing'
if grep -qF 'prove-2: ALL MUTANTS CAUGHT' "$root/out"; then bad 'ignored regression failure'; fi
[ ! -e "$stamp" ] || bad 'failed regression check wrote a pass stamp'
echo docs >> README.md
(TEST_HEAD_FAIL=; runp 0 'prove-2 fast: PASS head' --fast)
[ ! -e "$stamp" ] || bad 'head-scope run wrote a pass stamp'
reset

# 4. Insufficient or unknown tmpfs space falls back to disk.
if [ -d /dev/shm ] && [ -w /dev/shm ]; then
  shm_probe=$("$TEST_MKTEMP" -d /dev/shm/sf-prove-2.XXXXXX)
  echo "$shm_probe" >> "$root/outside"
  shm_exec=0
  if (printf '#!/bin/sh\nexit 0\n' > "$shm_probe/probe" && chmod +x "$shm_probe/probe" && "$shm_probe/probe") >/dev/null 2>&1; then shm_exec=1; fi
  rm -rf "$shm_probe"
  for free in 1024 unavailable 131072; do
    reset
    echo docs >> README.md
    (unset SF_PROVE_TMPDIR; TEST_DF=$free; export TEST_DF; TEST_HEAD_FAIL=; runp 0 'prove-2 fast: PASS head' --fast)
    d=$(cat "$root/scratch")
    if [ "$free" = 131072 ] && [ "$shm_exec" = 1 ]; then want=/dev/shm/; else want=/tmp/; fi
    case "$d" in "$want"sf-prove-2.*) ;; *) bad "free space $free: unexpected scratch directory $d" ;; esac
    [ ! -e "$d" ] || bad "scratch directory left: $d"
  done
fi

# Simulate noexec directories without mounting filesystems.
TEST_REAL_CHMOD=$(command -v chmod)
export TEST_REAL_CHMOD
cat > "$root/bin/chmod" <<'SH'
#!/bin/sh
for a do
  case "${TEST_NOEXEC:-}:$a" in
    1:/dev/shm/sf-prove-2.*/exec-probe)
      : > "$TEST_ROOT/noexec-hit"
      exec "$TEST_REAL_CHMOD" a-x "$a" ;;
    all:*/sf-prove-2.*/exec-probe|fallback:/tmp/sf-prove-2.*/exec-probe)
      exec "$TEST_REAL_CHMOD" a-x "$a" ;;
  esac
done
exec "$TEST_REAL_CHMOD" "$@"
SH
"$TEST_REAL_CHMOD" +x "$root/bin/chmod"

# 4a. /dev/shm must allow executing scripts, otherwise use disk scratch space.
if [ -d /dev/shm ] && [ -w /dev/shm ]; then
  reset
  echo docs >> README.md
  : > "$root/outside"
  (unset SF_PROVE_TMPDIR; TEST_DF=131072 TEST_NOEXEC=1; export TEST_DF TEST_NOEXEC; TEST_HEAD_FAIL=; runp 0 'prove-2 fast: PASS head' --fast)
  grep -q '^/dev/shm/sf-prove-2\.' "$root/outside" || bad 'noexec simulation did not start on /dev/shm'
  [ -f "$root/noexec-hit" ] || bad 'noexec simulation did not intercept the execution probe'
  d=$(cat "$root/scratch")
  case "$d" in /tmp/sf-prove-2.*) ;; *) bad "noexec /dev/shm: unexpected scratch directory $d" ;; esac
  [ "$(cat "$root/child-tmpdir")" = "$d" ] || bad "noexec fallback: child TMPDIR is not $d"
  while IFS= read -r d; do
    [ ! -e "$d" ] || bad "noexec fallback left scratch directory: $d"
  done < "$root/outside"
fi

# 4a-2. Scratch creation failures and non-executable scratch directories stop before tests run.
expect_stopped() {
  msg=$1
  for mode in --fast --full; do
    rm -f "$root/child-tmpdir" "$root/scratch" "$stamp"
    if [ "$mode" = --fast ]; then fingerprint > "$stamp"; fi
    runp 1 "$msg" "$mode"
    [ ! -e "$root/child-tmpdir" ] || bad "$msg: child process ran"
    if [ -f "$root/scratch" ]; then
      d=$(cat "$root/scratch")
      [ ! -e "$d" ] || bad "$msg: scratch directory left: $d"
    fi
    if [ -f "$root/outside" ]; then
      while IFS= read -r d; do
        [ ! -e "$d" ] || bad "$msg: scratch directory left: $d"
      done < "$root/outside"
    fi
  done
  rm -f "$stamp"
}
reset
echo docs >> README.md
(TEST_MKTEMP_FAIL=first; export TEST_MKTEMP_FAIL; expect_stopped 'prove-2: FAIL cannot create scratch directory in')
(TEST_NOEXEC=all; export TEST_NOEXEC; expect_stopped 'prove-2: FAIL cannot execute scripts in scratch directory')
if [ -d /dev/shm ] && [ -w /dev/shm ]; then
  (unset SF_PROVE_TMPDIR; TEST_DF=131072 TEST_NOEXEC=all TEST_MKTEMP_FAIL=fallback; export TEST_DF TEST_NOEXEC TEST_MKTEMP_FAIL
   expect_stopped 'prove-2: FAIL cannot create scratch directory in /tmp')
  (unset SF_PROVE_TMPDIR; TEST_DF=131072 TEST_NOEXEC=all; export TEST_DF TEST_NOEXEC
   expect_stopped 'prove-2: FAIL cannot execute scripts in scratch directory /tmp/')
  (unset SF_PROVE_TMPDIR; TEST_DF=1024 TEST_NOEXEC=fallback; export TEST_DF TEST_NOEXEC
   expect_stopped 'prove-2: FAIL cannot execute scripts in scratch directory /tmp/')
fi
rm -f "$root/bin/chmod"

# 4b. Children receive TMPDIR; the persistent Go build cache setting is preserved.
(TEST_HEAD_FAIL=; GOCACHE="$root/go-cache"; export GOCACHE; runp 0 'prove-2 fast: PASS head' --fast)
d=$(cat "$root/scratch")
[ "$(cat "$root/child-tmpdir")" = "$d" ] || bad "child TMPDIR $(cat "$root/child-tmpdir"), expected $d"
[ "$(cat "$root/child-gocache")" = "$root/go-cache" ] || bad 'GOCACHE was changed'
[ ! -e "$d" ] || bad "scratch directory left: $d"
(unset GOCACHE; TEST_HEAD_FAIL=; runp 0 'prove-2 fast: PASS head' --fast)
[ "$(cat "$root/child-gocache")" = '<unset>' ] || bad 'default GOCACHE was overridden'

# 5. Signals remove the scratch directory. Signal only the exact child process group.
REAL_NODE=$(PATH="$TEST_ORIGINAL_PATH" command -v node)
"$REAL_NODE" --input-type=module - "$root" <<'NODE'
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
const root = process.argv[2];
for (const [sig, code] of [["SIGINT",130],["SIGTERM",143],["SIGHUP",129]]) {
  fs.rmSync(root + "/ready", { force: true });
  const child = spawn("sh", ["layers/2-agents/prove.sh", "--fast"], {
    env: { ...process.env, TEST_SIGNAL: "1" }, detached: true, stdio: "ignore"
  });
  const done = new Promise(resolve => child.on("close", resolve));
  try {
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(root + "/ready") && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(fs.existsSync(root + "/ready"), "did not reach head check");
    process.kill(-child.pid, sig);
    assert.equal(await done, code, sig);
    const scratch = fs.readFileSync(root + "/scratch", "utf8").trim();
    assert.ok(scratch && !fs.existsSync(scratch), sig + " left scratch directory");
  } finally {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  }
}
NODE

# 6. Isolated copies omit Git-ignored files but keep tracked and untracked working files.
"$REAL_NODE" --input-type=module - "$(dirname "$src")/noodle-run.mjs" "$root" <<'NODE'
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
const [driver, root] = process.argv.slice(2);
const source = fs.readFileSync(driver, "utf8");
const start = source.indexOf("function copyRepoIsolated(");
const end = source.indexOf("async function runSingleTicket(", start);
assert.ok(start >= 0 && end > start, "copyRepoIsolated not found");
const tmpRoot = path.join(root, "copy-test");
fs.mkdirSync(tmpRoot);
const copy = new Function("fs", "os", "path", "spawnSync",
  source.slice(start, end) + "\nreturn copyRepoIsolated;")(
  fs, { tmpdir: () => tmpRoot }, path, spawnSync);
const repo = path.join(tmpRoot, "repo");
function put(base, name, content = name) {
  fs.mkdirSync(path.dirname(path.join(base, name)), { recursive: true });
  fs.writeFileSync(path.join(base, name), content);
}
function git(...args) {
  const r = spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t",
    "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}
put(repo, ".gitignore", "dist/\n*.log\nnode_modules/\n");
put(repo, "tracked.txt", "original");
put(repo, "deleted.txt");
put(repo, "tracked.log", "tracked despite ignore rule");
put(repo, "bin/skip");
git("init", "-q", "-b", "main");
git("add", "-A");
git("add", "-f", "tracked.log");
git("commit", "-q", "-m", "base");
put(repo, "tracked.txt", "modified");
fs.unlinkSync(path.join(repo, "deleted.txt"));
put(repo, "new dir/new file.txt");
put(repo, "run.sh", "#!/bin/sh\n");
fs.chmodSync(path.join(repo, "run.sh"), 0o755);
fs.symlinkSync("tracked.txt", path.join(repo, "link"));
put(repo, "dist/tracked.txt");
git("add", "-f", "dist/tracked.txt");
put(repo, "dist/large.bin", "");
fs.truncateSync(path.join(repo, "dist/large.bin"), 8 * 1024 * 1024);
put(repo, "nested/output.log");
put(repo, "app/node_modules/pkg/index.js");
put(repo, "node_modules/pkg/index.js");

const linked = path.join(tmpRoot, "linked");
git("worktree", "add", "-q", "--detach", linked);
put(linked, "dist/ignored.bin");
put(linked, "untracked-linked.txt");

for (const dir of [repo, linked]) {
  const copied = copy(dir);
  try {
    assert.equal(fs.readFileSync(path.join(copied, "tracked.log"), "utf8"), "tracked despite ignore rule");
    assert.ok(!fs.existsSync(path.join(copied, "dist/large.bin")), "ignored large file was copied");
    assert.ok(!fs.existsSync(path.join(copied, "dist/ignored.bin")), "ignored file in linked worktree was copied");
    assert.ok(!fs.existsSync(path.join(copied, "bin")), "previously excluded top-level entry was copied");
    if (dir === repo) {
      assert.equal(fs.readFileSync(path.join(copied, "tracked.txt"), "utf8"), "modified");
      assert.equal(fs.readFileSync(path.join(copied, "new dir/new file.txt"), "utf8"), "new dir/new file.txt");
      assert.ok(fs.existsSync(path.join(copied, "dist/tracked.txt")));
      assert.ok(!fs.existsSync(path.join(copied, "deleted.txt")));
      assert.ok(!fs.existsSync(path.join(copied, "nested/output.log")), "ignored nested file was copied");
      assert.ok(!fs.existsSync(path.join(copied, "app/node_modules/pkg/index.js")), "ignored nested dependency was copied");
      assert.ok(!fs.existsSync(path.join(copied, "node_modules")));
      assert.equal(fs.statSync(path.join(copied, "run.sh")).mode & 0o777, 0o755);
      assert.ok(fs.lstatSync(path.join(copied, "link")).isSymbolicLink());
      assert.equal(fs.readFileSync(path.join(copied, "link"), "utf8"), "modified");
    } else {
      assert.ok(fs.existsSync(path.join(copied, "untracked-linked.txt")));
    }
  } finally {
    fs.rmSync(copied, { recursive: true, force: true });
  }
}
const plain = path.join(tmpRoot, "plain");
put(plain, "dist/file");
const plainCopy = copy(plain);
assert.equal(fs.readFileSync(path.join(plainCopy, "dist/file"), "utf8"), "dist/file");
fs.rmSync(tmpRoot, { recursive: true, force: true });
NODE

# 7. A failed run on tmpfs reports scratch usage without changing its exit code.
if [ -d /dev/shm ] && [ -w /dev/shm ]; then
  hint_probe=$("$TEST_MKTEMP" -d /dev/shm/sf-prove-2.XXXXXX)
  echo "$hint_probe" >> "$root/outside"
  hint_exec=0
  if (printf '#!/bin/sh\nexit 0\n' > "$hint_probe/probe" && chmod +x "$hint_probe/probe" && "$hint_probe/probe") >/dev/null 2>&1; then
    hint_exec=1
  fi
  rm -rf "$hint_probe"
  if [ "$hint_exec" -eq 1 ]; then
    reset
    echo docs >> README.md
    (unset SF_PROVE_TMPDIR; TEST_DF=131072; export TEST_DF; TEST_HEAD_FAIL=1
     runp 1 'PROVE FAIL: clean head does not pass' --fast)
    grep -qF 'was on shared tmpfs (/dev/shm)' "$root/out" || bad 'missing tmpfs failure hint'
    grep -qF 'tmpfs 2000000 0 131072 0% /dev/shm' "$root/out" || bad 'missing tmpfs disk usage'
    grep -qF 'SF_PROVE_TMPDIR=/tmp' "$root/out" || bad 'missing disk override hint'
    d=$(cat "$root/scratch")
    [ ! -e "$d" ] || bad "failed tmpfs run left scratch directory: $d"
    (unset SF_PROVE_TMPDIR; TEST_DF=131072; export TEST_DF; TEST_HEAD_FAIL=
     runp 0 'prove-2 fast: PASS head' --fast)
    if grep -qF 'was on shared tmpfs' "$root/out"; then bad 'successful run printed tmpfs failure hint'; fi
  fi
fi
reset
echo docs >> README.md
# The fixture root itself may be on /dev/shm when the full proof runs this test.
(SF_PROVE_TMPDIR=/tmp; export SF_PROVE_TMPDIR; TEST_HEAD_FAIL=1; runp 1 'PROVE FAIL: clean head does not pass' --fast)
if grep -qF 'was on shared tmpfs' "$root/out"; then bad 'disk scratch run printed tmpfs failure hint'; fi
