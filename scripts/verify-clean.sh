#!/bin/sh
# verify:clean - THE verify command for the Software Factory.
# Clones a ref into a temp dir on a named branch, takes the shared lock, refreshes provider
# auth, runs npm ci, make check, make prove-1..7 and gitleaks, and always runs make down.
# Full stdout/stderr of every step goes to the log dir. Stops at the first failure.
#
# Usage: npm run verify:clean [-- <ref>]      (default ref: HEAD of the current repo)
#        sh scripts/verify-clean.sh [<ref>]
set -u

PATH="$HOME/.local/go/bin:$PATH"
export PATH
LOCK=/tmp/sf-verify.lock

# Second phase: the same script re-executed by flock while holding the shared lock.
if [ "${1:-}" = "--locked" ]; then
  clone=$2
  logs=$3
  started=0
  cleanup() {
    rc=$?
    if [ "$started" -eq 1 ]; then
      (cd "$clone" && make down) >"$logs/down.log" 2>&1
      down_rc=$?
      if [ "$down_rc" -eq 0 ]; then echo "PASS down"; else echo "FAIL down (exit $down_rc) log: $logs/down.log"; [ "$rc" -eq 0 ] && rc=1; fi
    fi
    exit "$rc"
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP

  step() {
    name=$1
    shift
    "$@" >"$logs/$name.log" 2>&1
    rc=$?
    if [ "$rc" -eq 0 ]; then echo "PASS $name"; return 0; fi
    echo "FAIL $name (exit $rc) log: $logs/$name.log"
    tail -n 20 "$logs/$name.log" | sed 's/^/    /'
    exit 1
  }

  cd "$clone" || exit 1
  echo "PASS lock acquired $(date +%H:%M:%S)"
  step sync-auth sh layers/2-agents/sync-auth.sh
  started=1
  step up make up
  step npm-ci podman compose -f compose.yaml exec -T factory npm ci
  step check make check
  for n in 1 2 3 4 5 6 7; do
    step "prove-$n" make "prove-$n"
  done
  step gitleaks podman run --rm -v "$clone:/repo:ro" zricethezav/gitleaks:latest detect --source /repo --no-banner
  echo "verify:clean PASS"
  exit 0
fi

src=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "verify:clean: FAIL not inside a git repo"; exit 2; }
ref=${1:-HEAD}
sha=$(git -C "$src" rev-parse --verify --quiet "$ref^{commit}") || { echo "verify:clean: FAIL unknown ref $ref"; exit 2; }

stamp=$(date +%Y%m%d-%H%M%S)
logs="$src/.verify/clean-$stamp-$$"
mkdir -p "$logs" || exit 2
work=$(mktemp -d /tmp/sf-verify-clean.XXXXXX) || exit 2
clone="$work/repo"
branch="verify-clean/$stamp-$$"

finish() {
  rc=$?
  rm -rf "$work"
  echo "logs: $logs"
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

echo "verify:clean ref=$ref sha=$sha branch=$branch"
if git clone -q --no-checkout "$src" "$clone" >"$logs/clone.log" 2>&1 \
  && git -C "$clone" checkout -q -b "$branch" "$sha" >>"$logs/clone.log" 2>&1 \
  && [ "$(git -C "$clone" symbolic-ref --quiet --short HEAD)" = "$branch" ] \
  && [ "$(git -C "$clone" rev-parse HEAD)" = "$sha" ]; then
  echo "PASS clone (branch $branch at $(git -C "$clone" rev-parse --short HEAD))"
else
  echo "FAIL clone log: $logs/clone.log"
  exit 1
fi

echo "WAIT lock $LOCK $(date +%H:%M:%S)"
self=$(CDPATH= cd -- "$(dirname "$0")" && pwd)/$(basename "$0")
flock "$LOCK" sh "$self" --locked "$clone" "$logs"
rc=$?
if [ "$rc" -eq 0 ]; then echo "PASS locked-run"; else echo "FAIL locked-run (exit $rc)"; fi
exit "$rc"
