#!/bin/sh
# Stages local claude, codex (+ helper binaries), grok ELFs and public MIT pstack skills into a
# temporary build context, builds localhost/sf-agent:local, and removes the temporary staging directory.
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d /tmp/sf-agent-build.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"

for bin in claude codex grok; do
  src=$(command -v "$bin" || true)
  if [ -z "$src" ]; then
    echo "FAIL: $bin not found in PATH on host" >&2
    exit 1
  fi
  real=$(readlink -f "$src")
  cp "$real" "$tmp/bin/$bin"
  if [ "$bin" = "codex" ]; then
    codex_dir=$(dirname "$real")
    for helper in codex-code-mode-host codex-exec-server; do
      if [ -f "$codex_dir/$helper" ]; then
        cp "$(readlink -f "$codex_dir/$helper")" "$tmp/bin/$helper"
      fi
    done
  fi
done

pstack_src="${PSTACK_SRC:-$HOME/pstack/skills}"
if [ ! -d "$pstack_src" ]; then
  echo "FAIL: pstack skills not found at $pstack_src" >&2
  exit 1
fi
cp -rL "$pstack_src" "$tmp/pstack-skills"
rm -rf "$tmp/pstack-skills"/*/.git "$tmp/pstack-skills"/*/node_modules 2>/dev/null || true

cp "$root/Containerfile.agent" "$tmp/Containerfile.agent"
podman build -t localhost/sf-agent:local -f "$tmp/Containerfile.agent" "$tmp"
