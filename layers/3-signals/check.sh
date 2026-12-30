#!/bin/sh
# Layer 3, Signals: verify local webhook + file inbox wake-up, grouping, and noise suppression.
set -eu
out_dir=${SIGNALS_DIR:-evidence/layer3}
rm -rf "$out_dir"
mkdir -p "$out_dir/inbox"

node layers/3-signals/watcher.mjs --inbox "$out_dir/inbox" --out "$out_dir" --port 18787 > "$out_dir/watcher.log" 2>&1 &
wpid=$!
trap 'kill "$wpid" 2>/dev/null || true' EXIT

# Wait for listener
i=0
while [ "$i" -lt 40 ]; do
  if node -e 'fetch("http://127.0.0.1:18787/health").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'; then
    break
  fi
  i=$((i + 1))
  sleep 0.1
done

# 1. Drop two noise/info events as files (must be suppressed)
cat > "$out_dir/inbox/01-noise.json" <<'JSON'
{"id":"e1","source":"ci","group":"build-1","kind":"info","summary":"NOISE_BUILD_STARTED"}
JSON
cat > "$out_dir/inbox/02-noise.json" <<'JSON'
{"id":"e2","source":"cron","group":"heartbeat","kind":"noise","summary":"NOISE_HEARTBEAT_OK"}
JSON

# 2. Drop one decision event as file + send a related decision via HTTP webhook (must group into 1)
cat > "$out_dir/inbox/03-decision-file.json" <<'JSON'
{"id":"e3","source":"worker-1","group":"ticket-reset-btn","kind":"decision","summary":"Reset button passed gates 4/5/6","action":"Approve merge to main"}
JSON

node --input-type=module -e '
async function post(ev) {
  const r = await fetch("http://127.0.0.1:18787/signal", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(ev),
  });
  if (r.status !== 202) throw new Error("HTTP " + r.status);
}
await post({id:"e4",source:"reviewer","group":"ticket-reset-btn",kind:"decision",summary:"Video verified for reset button",action:"Approve merge to main"});
await post({id:"e5",source:"ledger","group":"budget-warn",kind:"alert",summary:"Budget reached 80% of cap",action:"Confirm cap or pause queue"});
'

# Give fs.watch a brief moment, then verify digest
sleep 0.2
node - "$out_dir/digest.json" "$out_dir/digest.md" <<'NODE'
const fs = require("fs");
const digest = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const md = fs.readFileSync(process.argv[3], "utf8");

if (digest.totalEvents !== 5) throw new Error("Expected 5 total events, got " + digest.totalEvents);
if (digest.droppedCount !== 2) throw new Error("Expected 2 dropped noise events, got " + digest.droppedCount);
if (digest.decisionsCount !== 2) throw new Error("Expected 2 grouped decisions, got " + digest.decisionsCount);
if (md.includes("NOISE_BUILD_STARTED") || md.includes("NOISE_HEARTBEAT_OK")) {
  throw new Error("Noise leaked into digest.md");
}
const resetGroup = digest.decisions.find((d) => d.group === "ticket-reset-btn");
if (!resetGroup || resetGroup.count !== 2) {
  throw new Error("Expected ticket-reset-btn grouped count=2, got " + JSON.stringify(resetGroup));
}
console.log("PASS webhook+inbox wake-up (5 events -> 2 grouped decisions, 2 noise dropped)");
console.log("PASS decision-only digest " + process.argv[3]);
NODE

echo "check-3: ALL PASS"
