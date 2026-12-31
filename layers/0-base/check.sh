#!/bin/sh
# Phase 0: the container is isolated and can reach the npm registry.
set -u
fail=0
ok() { echo "PASS $*"; }
bad() { echo "FAIL $*"; fail=1; }

uid=$(id -u)
[ "$uid" != "0" ] && ok "non-root uid=$uid" || bad "running as root"

node_v=$(node --version)
case "$node_v" in v22.*) ok "node $node_v" ;; *) bad "node $node_v" ;; esac

code=$(node -e 'fetch("https://registry.npmjs.org/").then(r=>{console.log(r.status)}).catch(e=>{console.log("ERR "+e.message)})')
[ "$code" = "200" ] && ok "npm registry reachable http=$code" || bad "npm registry http=$code"

for p in /home/kos /home/kos/.claude /home/kos/.codex /srv/srif /home/srif-agent; do
  if [ -e "$p" ]; then bad "host path visible: $p"; else ok "host path not visible: $p"; fi
done

# Bind mounts other than the repo would show up as extra mounts under /work or /home.
extra=$(awk '$5 != "/" && $5 !~ /^\/(proc|sys|dev|etc\/hosts|etc\/hostname|etc\/resolv\.conf|run)/ {print $5}' /proc/self/mountinfo | grep -v '^/work' || true)
if [ -n "$extra" ]; then bad "unexpected mounts: $extra"; else ok "only the repo is mounted at /work"; fi

# secrets must be ignored both as a directory and as a symlink (secrets/ matches only a directory).
if [ -e /work/secrets ] || [ -L /work/secrets ]; then
  if git -C /work check-ignore -q secrets; then ok "secrets ignored (already present)"; else bad "secrets is not gitignored"; fi
else
  ln -s /nonexistent-secrets-target /work/secrets
  if git -C /work check-ignore -q secrets; then ok "secrets symlink is gitignored"; else bad "secrets symlink is not gitignored (use /secrets in .gitignore)"; fi
  rm -f /work/secrets
fi

nets=$(ls /sys/class/net | tr '\n' ' ')
echo "INFO interfaces: $nets"

[ "$fail" -eq 0 ] && echo "check-0: ALL PASS" || { echo "check-0: FAIL"; exit 1; }
