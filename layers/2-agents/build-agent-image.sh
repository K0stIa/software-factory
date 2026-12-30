#!/bin/sh
# Stages local claude, codex, and grok ELF binaries into a temporary build context,
# builds localhost/sf-agent:local, and removes the temporary staging directory.
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d /tmp/sf-agent-build.XXXXXX)
trap 'rm -rf "$tmp"' EXIT

for bin in claude codex grok; do
  src=$(command -v "$bin" || true)
  if [ -z "$src" ]; then
    echo "FAIL: $bin not found in PATH on host" >&2
    exit 1
  fi
  real=$(readlink -f "$src")
  cp "$real" "$tmp/$bin"
done

cp "$root/Containerfile.agent" "$tmp/Containerfile.agent"
podman build -t localhost/sf-agent:local -f "$tmp/Containerfile.agent" "$tmp"
