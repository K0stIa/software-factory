// Cancel a real noodle dispatch running a harmless container; no model is called.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readLedger, readReservations } from "./ledger.mjs";

const factory = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-cancel-"));
const realPodman = spawnSync("sh", ["-c", "command -v podman"], { encoding: "utf8" }).stdout.trim();
const containers = path.join(tmp, "containers");
const ledger = path.join(tmp, "ledger.jsonl");
const runtime = path.join(tmp, "runtime");
fs.mkdirSync(runtime);
let child;

try {
  fs.writeFileSync(path.join(tmp, "podman"), [
    "#!/bin/sh",
    'if [ "$1" = run ]; then',
    '  while [ "$1" != "--name" ]; do shift; done',
    '  echo "$2" >> "$SF_CANCEL_CONTAINERS"',
    '  exec "$SF_CANCEL_PODMAN" run --rm --name "$2" --entrypoint sleep localhost/sf-factory:local 120',
    "fi",
    'exec "$SF_CANCEL_PODMAN" "$@"',
    "",
  ].join("\n"), { mode: 0o755 });

  child = spawn(path.join(factory, "bin", "noodle"), [
    "dispatch", "--role", "worker", "--provider", "claude",
    "--worktree", tmp, "--prompt", "probe", "--budget-usd", "0.01",
    "--name", "cancel-probe", "--runtime-dir", runtime,
  ], {
    env: { ...process.env, PATH: tmp + ":" + process.env.PATH, TMPDIR: runtime,
      SF_FACTORY_DIR: factory, SF_LEDGER: ledger, SF_BUDGET_USD: "1",
      SF_CANCEL_PODMAN: realPodman, SF_CANCEL_CONTAINERS: containers },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => output += d);
  child.stderr.on("data", (d) => output += d);
  const exited = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));

  let name = "";
  let running = false;
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(containers)) name = fs.readFileSync(containers, "utf8").trim();
    if (name) {
      const r = spawnSync(realPodman, ["inspect", "--format", "{{.State.Running}}", name], { encoding: "utf8" });
      if (r.stdout.trim() === "true") { running = true; break; }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(running, "probe container did not start: " + output);
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
  const result = await exited;
  clearTimeout(timer);
  assert.notEqual(result.code, 0, "canceled dispatch must fail");
  assert.equal(result.signal, null, "dispatch must exit after cleanup: " + output);
  const exists = spawnSync(realPodman, ["container", "exists", name]).status === 0;
  assert.equal(exists, false, "canceled container still exists");
  const auth = fs.readdirSync(path.join(runtime, "sessions")).map((s) => path.join(runtime, "sessions", s, "auth"));
  assert.equal(auth.some((p) => fs.existsSync(p)), false, "staged auth remains");
  assert.equal(readReservations(ledger).length, 0, "reservation remains");
  const rows = readLedger(ledger);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].estUsd, 0.01);
  assert.notEqual(rows[0].exitCode, 0);
  console.log("PASS canceled dispatch: container removed, staged auth removed, ledger settled at $0.01");
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  if (fs.existsSync(containers)) {
    for (const name of fs.readFileSync(containers, "utf8").trim().split("\n")) {
      if (name) spawnSync(realPodman, ["rm", "-f", "-t", "0", name]);
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
