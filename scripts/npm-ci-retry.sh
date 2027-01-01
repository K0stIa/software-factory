#!/bin/sh
# npm ci with retries for transient registry network errors only.
# Retries (3 attempts, backoff 10s then 30s) only when the failed attempt reports
# ECONNRESET, ETIMEDOUT, or a registry 5xx. Any other failure is returned at once.
# Every attempt is printed, so the step log keeps each attempt's full output.
# Usage: sh scripts/npm-ci-retry.sh <command> [args...]
set -u
max=3
attempt=1
while :; do
  echo "npm-ci attempt $attempt/$max: $*"
  out=$(mktemp)
  "$@" >"$out" 2>&1
  rc=$?
  cat "$out"
  if [ "$rc" -eq 0 ]; then
    echo "npm-ci attempt $attempt/$max: exit 0"
    rm -f "$out"
    exit 0
  fi
  echo "npm-ci attempt $attempt/$max: exit $rc"
  if [ "$attempt" -ge "$max" ] || ! grep -Eq 'ECONNRESET|ETIMEDOUT|npm error (code )?E?5[0-9][0-9]\b| 5[0-9][0-9] (Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)' "$out"; then
    rm -f "$out"
    exit "$rc"
  fi
  rm -f "$out"
  delay=$((attempt * 20 - 10))
  echo "npm-ci: network error, retrying in ${delay}s"
  sleep "$delay"
  attempt=$((attempt + 1))
done
