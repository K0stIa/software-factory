#!/bin/sh
# CI entry point on the minis runner: one make check at a time, and the stack always goes down.
# Parallel runs wait on /tmp/sf-ci.lock. The EXIT trap runs make down on success and on failure.
set -u

PATH="$HOME/.local/go/bin:$PATH"
export PATH

cleanup() {
  rc=$?
  trap - EXIT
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

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

make up || exit 1
sh scripts/npm-ci-retry.sh podman compose -f compose.yaml exec -T factory npm ci || exit 1
make check || exit 1
