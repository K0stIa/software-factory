#!/bin/sh
# Proof for npm-ci-retry.sh: transient network errors are retried, other errors are not.
set -u
root=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
script="$root/scripts/npm-ci-retry.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail=0

# Fake npm: fails with the message in $tmp/msg for the first $tmp/fails calls, then succeeds.
cat > "$tmp/fake-npm" <<'EOF'
#!/bin/sh
n=$(cat "$FAKE_COUNT" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$FAKE_COUNT"
if [ "$n" -le "$FAKE_FAILS" ]; then cat "$FAKE_MSG"; exit 1; fi
echo "added 100 packages"; exit 0
EOF
chmod +x "$tmp/fake-npm"
export FAKE_COUNT="$tmp/count" FAKE_MSG="$tmp/msg"

run_case() { rm -f "$FAKE_COUNT"; FAKE_FAILS=$1; export FAKE_FAILS; printf '%s\n' "$2" > "$tmp/msg"; sh "$3" "$tmp/fake-npm" > "$tmp/out" 2>&1; rc=$?; calls=$(cat "$FAKE_COUNT"); }

run_case 2 'npm error code ECONNRESET
npm error network aborted' "$script"
if [ "$rc" -eq 0 ] && [ "$calls" -eq 3 ] && [ "$(grep -c '^npm-ci attempt' "$tmp/out")" -eq 6 ]; then
  echo "  PASS npm-ci retry: two ECONNRESET failures then success, 3 attempts each logged"
else echo "  FAIL npm-ci retry rc=$rc calls=$calls"; cat "$tmp/out"; fail=1; fi

run_case 1 'npm error code ETIMEDOUT' "$script"
if [ "$rc" -eq 0 ] && [ "$calls" -eq 2 ]; then echo "  PASS npm-ci retry: ETIMEDOUT retried"; else echo "  FAIL ETIMEDOUT rc=$rc calls=$calls"; fail=1; fi

run_case 1 'npm error 503 Service Unavailable' "$script"
if [ "$rc" -eq 0 ] && [ "$calls" -eq 2 ]; then echo "  PASS npm-ci retry: registry 503 retried"; else echo "  FAIL 503 rc=$rc calls=$calls"; cat "$tmp/out"; fail=1; fi

run_case 1 'npm error code EUSAGE
npm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.' "$script"
if [ "$rc" -ne 0 ] && [ "$calls" -eq 1 ]; then echo "  PASS npm-ci retry: lockfile error fails at once, no retry"; else echo "  FAIL non-network rc=$rc calls=$calls"; fail=1; fi

run_case 5 'npm error code ECONNRESET' "$script"
if [ "$rc" -ne 0 ] && [ "$calls" -eq 3 ]; then echo "  PASS npm-ci retry: persistent network error stops after 3 attempts"; else echo "  FAIL persistent rc=$rc calls=$calls"; fail=1; fi

# Mutant: no retry (max=1). The transient ECONNRESET then fails the step.
sed 's/^max=3$/max=1/' "$script" > "$tmp/mutant.sh"
grep -q '^max=1$' "$tmp/mutant.sh" || { echo "  FAIL mutant replacement"; fail=1; }
run_case 2 'npm error code ECONNRESET' "$tmp/mutant.sh"
if [ "$rc" -ne 0 ] && [ "$calls" -eq 1 ]; then echo "  CAUGHT mutant npm-ci-no-retry: without retries, a transient ECONNRESET fails npm ci"; else echo "  SURVIVED mutant npm-ci-no-retry rc=$rc calls=$calls"; fail=1; fi

[ "$fail" -eq 0 ] && echo "prove-npm-ci-retry: ALL CHECKS PASS" || { echo "prove-npm-ci-retry: FAIL"; exit 1; }
