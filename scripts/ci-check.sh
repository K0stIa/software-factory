#!/bin/sh
# CI entry point on the minis runner: one make check at a time, and the stack always goes down.
# Parallel CI runs wait on /tmp/sf-ci.lock, and verify:clean shares sf-factory, so this script
# also waits on its lock /tmp/sf-verify.lock. The EXIT trap runs make down on success, on failure,
# and on INT/TERM/HUP (a cancelled or timed-out Actions step). Long commands run in the background
# so the shell handles the signal at once instead of after the command ends.
set -u

PATH="$HOME/.local/go/bin:$PATH"
export PATH

child=""

run() {
  # Own process group, so cleanup can stop the command and everything it started.
  setsid "$@" &
  child=$!
  wait "$child"
  rc=$?
  child=""
  return "$rc"
}

cleanup() {
  rc=$?
  trap - EXIT
  trap '' INT TERM HUP
  if [ -n "$child" ]; then
    kill -TERM -"$child" 2>/dev/null
    kill "$child" 2>/dev/null
    wait "$child" 2>/dev/null
  fi
  make down
  down_rc=$?
  if [ "$down_rc" -eq 0 ]; then
    echo "ci-check: make down done"
  else
    echo "ci-check: make down failed (exit $down_rc)"
    [ "$rc" -eq 0 ] && rc=1
  fi
  exit "$rc"
}

exec 9>/tmp/sf-ci.lock || exit 1
flock 9 || exit 1
exec 8>/tmp/sf-verify.lock || exit 1
flock 8 || exit 1

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

run make up || exit 1
run sh scripts/npm-ci-retry.sh podman compose -f compose.yaml exec -T factory npm ci || exit 1
run make check || exit 1
