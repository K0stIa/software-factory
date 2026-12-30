#!/usr/bin/env node
// Deterministic prove-2 fixtures for optional best-of-N forks. No containers or models are used.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const invoked = path.basename(process.argv[1] || "");
const root = process.env.SF_FIXTURE;
const log = (entry) => fs.appendFileSync(path.join(root, "events.jsonl"), JSON.stringify(entry) + "\n");
const readEvents = () => fs.readFileSync(path.join(root, "events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const scenario = () => JSON.parse(fs.readFileSync(path.join(root, "scenario.json"), "utf8"));

function fakePodman(args) {
  const mounts = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-v") {
      const [src, dst] = args[i + 1].split(":");
      mounts[dst] = src;
    }
  }
  const value = (flag) => args[args.indexOf(flag) + 1];
  if (args.at(-1).includes("PASS lead-readonly")) {
    log({ type: "lead-probe" });
    console.log("PASS lead-readonly write-blocked");
    return 0;
  }
  if (args.includes("/sf-factory/layers/2-agents/run-agent.mjs")) {
    const role = value("--role");
    const cmd = args.slice(args.indexOf("/sf-factory/layers/2-agents/run-agent.mjs") + 1);
    for (let i = 0; i < cmd.length; i++) {
      if (cmd[i] === "--secrets") cmd[i + 1] = path.join(root, "secrets");
      if (cmd[i] === "--ledger") cmd[i + 1] = path.join(root, "ledger.jsonl");
    }
    const rd = path.join(root, "ledger.jsonl.reservations");
    const reserved = fs.existsSync(rd) ? fs.readdirSync(rd).filter((f) => f.endsWith(".json")).length : 0;
    if (role === "worker") {
      log({ type: "worker-start", work: mounts["/work"], evidence: mounts["/sf-evidence"], initial: fs.readFileSync(path.join(mounts["/work"], "base.txt"), "utf8"), reserved });
    } else {
      log({ type: role });
    }
    const r = spawnSync(process.execPath, [path.join(mounts["/sf-factory"], "layers/2-agents/run-agent.mjs"), ...cmd], {
      cwd: mounts["/work"],
      env: { ...process.env, SF_FIXTURE_WORKER: role === "worker" ? "1" : "0" },
      encoding: "utf8",
    });
    if (role === "worker") log({ type: "worker-end", work: mounts["/work"] });
    process.stdout.write(r.stdout || "");
    process.stderr.write(r.stderr || "");
    return r.status ?? 1;
  }
  if (args.includes("localhost/sf-factory:local")) {
    log({ type: "gate", work: mounts["/work"] });
    const r = spawnSync("sh", ["-c", args.at(-1)], { cwd: mounts["/work"], encoding: "utf8" });
    process.stdout.write(r.stdout || "");
    process.stderr.write(r.stderr || "");
    return r.status ?? 1;
  }
  if (args.at(-1).startsWith("You are a blind code reviewer.")) {
    const content = fs.readFileSync(path.join(mounts["/work"], "result.txt"), "utf8");
    log({ type: "review", content });
    const reject = scenario().rejectReview;
    console.log(reject && content.includes(reject) ? "FAIL\n- result.txt:1 fixture rejection" : "PASS");
    return 0;
  }
  console.error("unexpected fixture command");
  return 99;
}

function fakeClaude(args) {
  const prompt = args.at(-1);
  if (process.env.SF_FIXTURE_WORKER !== "1") {
    console.log(JSON.stringify({ result: "Fixture lead brief", total_cost_usd: 0.01 }));
    return 0;
  }
  const sc = scenario();
  const match = prompt.match(/You are attempt (\d+) of (\d+)/);
  const index = match ? Number(match[1]) : 1;
  const count = match ? Number(match[2]) : 1;
  const spec = sc.forks[index - 1] || sc.forks[0];
  if (sc.barrier) {
    const deadline = Date.now() + 10000;
    const started = () => readEvents().filter((e) => e.type === "worker-start").length;
    while (started() < Math.min(count, sc.barrier) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    if (started() < Math.min(count, sc.barrier)) {
      console.error("fixture workers did not run in parallel");
      return 3;
    }
  }
  const lines = [spec.ok ? "good" : "bad"];
  if (spec.marker) lines.push(spec.marker);
  while (lines.length < spec.lines) lines.push("extra-" + index);
  fs.writeFileSync("result.txt", lines.join("\n") + "\n");
  fs.writeFileSync("fork-marker-" + index, "only fork " + index + "\n");
  if (spec.crash) {
    console.error("fixture worker crashed");
    return 1;
  }
  console.log(JSON.stringify({ result: "worker done", total_cost_usd: spec.cost ?? 0.1 }));
  return 0;
}

if (invoked === "podman") process.exit(fakePodman(process.argv.slice(2)));
if (invoked === "claude") process.exit(fakeClaude(process.argv.slice(2)));

const { reserveForks, readReservations, releaseReservation, readLedger } = await import("./ledger.mjs");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-prove-forks-"));
const factory = path.resolve(path.dirname(self), "../..");

function fixture(name, sc, ticketExtra = {}) {
  const dir = path.join(tmp, name);
  for (const d of ["repo", "bin", "secrets/claude", "queue"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
  for (const name of ["podman", "claude"]) {
    fs.copyFileSync(self, path.join(dir, "bin", name));
    fs.chmodSync(path.join(dir, "bin", name), 0o755);
  }
  fs.writeFileSync(path.join(dir, "secrets/claude/.credentials.json"), "{}");
  fs.writeFileSync(path.join(dir, "repo/base.txt"), "base\n");
  fs.writeFileSync(path.join(dir, "scenario.json"), JSON.stringify(sc));
  const ticket = {
    id: "fork-test", outcome: "Write result.txt", constraints: ["minimal"],
    verify: ["grep -qx good result.txt"], budgetUsd: 0.5, ...ticketExtra,
  };
  fs.writeFileSync(path.join(dir, "ticket.json"), JSON.stringify(ticket));
  fs.writeFileSync(path.join(dir, "queue/001.json"), JSON.stringify(ticket));
  fs.writeFileSync(path.join(dir, "events.jsonl"), "");
  return dir;
}

function run(dir, args = [], budget = 10, from = factory) {
  const r = spawnSync(process.execPath, [
    path.join(from, "layers/2-agents/orchestrate.mjs"),
    "--mode", "run", "--repo", path.join(dir, "repo"),
    "--ledger", path.join(dir, "ledger.jsonl"), "--budget-usd", String(budget),
    "--out", path.join(dir, "out"), "--apply",
    ...(args.includes("QUEUE") ? [] : ["--ticket", path.join(dir, "ticket.json")]),
    ...args.map((a) => a === "QUEUE" ? path.join(dir, "queue") : a),
  ], {
    cwd: dir,
    encoding: "utf8",
    timeout: 60000,
    env: {
      ...process.env,
      PATH: path.join(dir, "bin") + path.delimiter + process.env.PATH,
      SF_FIXTURE: dir,
      SF_MAX_RUNS: "200",
      SF_BUDGET_USD: String(budget),
    },
  });
  if (r.error) throw r.error;
  const events = fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return {
    code: r.status,
    output: (r.stdout || "") + (r.stderr || ""),
    events,
    starts: events.filter((e) => e.type === "worker-start"),
    workers: readLedger(path.join(dir, "ledger.jsonl")).filter((e) => e.role === "worker"),
    reservations: readReservations(path.join(dir, "ledger.jsonl")),
  };
}

const json = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const mixed = { barrier: 3, forks: [
  { ok: false, lines: 1, cost: 0.1 },
  { ok: true, lines: 3, cost: 0.2 },
  { ok: false, lines: 1, cost: 0.15 },
] };

function expectOneWinner(dir, from = factory) {
  const r = run(dir, ["--forks", "3", "--review"], 10, from);
  assert.equal(r.code, 0, r.output);
  assert.equal(r.starts.length, 3, r.output);
  assert.equal(new Set(r.starts.map((e) => e.work)).size, 3);
  assert.equal(new Set(r.starts.map((e) => e.evidence)).size, 3);
  for (const e of r.starts) {
    assert.equal(e.initial, "base\n");
    assert.equal(fs.existsSync(e.work), false, "worker copy must be removed");
  }
  assert.equal(r.starts[0].reserved, 3);
  assert.equal(r.events.filter((e) => e.type === "lead").length, 1);
  assert.equal(r.events.filter((e) => e.type === "gate").length, 3);
  assert.equal(r.events.filter((e) => e.type === "review").length, 1);
  const result = json(path.join(dir, "out/result.json"));
  assert.equal(result.forks.winner, "fork-2");
  assert.equal(result.status, "done");
  assert.deepEqual(fs.readdirSync(path.join(dir, "repo")).sort(), ["base.txt", "fork-marker-2", "result.txt"]);
  assert.deepEqual(
    Object.fromEntries(r.workers.map((w) => [w.fork, w.estUsd])),
    { "fork-1": 0.1, "fork-2": 0.2, "fork-3": 0.15 },
  );
  assert.equal(r.reservations.length, 0);
  for (let i = 1; i <= 3; i++) {
    const d = path.join(dir, "out/forks/fork-" + i);
    for (const f of ["worker.diff", "worker.log", "result.json"]) assert.ok(fs.existsSync(path.join(d, f)), d + "/" + f);
  }
}

try {
  for (const [name, args, extra] of [
    ["default", [], {}],
    ["explicit-cli-one", ["--forks", "1"], {}],
    ["ticket-one", ["--forks", "3"], { forks: 1 }],
  ]) {
    const dir = fixture(name, { forks: [{ ok: true, lines: 1 }] }, extra);
    const r = run(dir, args);
    assert.equal(r.code, 0, r.output);
    assert.equal(r.starts.length, 1, r.output);
    assert.equal(r.workers.length, 1);
    assert.equal(r.workers[0].fork, undefined);
    assert.equal(fs.existsSync(path.join(dir, "out/forks")), false);
  }
  console.log("  PASS forks default: workers=1");

  expectOneWinner(fixture("one-winner", mixed));
  console.log("  PASS forks=3: workers=3 parallel, winner=fork-2, only winner applied, 3 per-fork ledger entries");

  const budget = fixture("budget", mixed);
  const br = run(budget, ["--forks", "3"], 1.2);
  assert.equal(br.code, 2, br.output);
  assert.equal(br.events.length, 0, br.output);
  assert.equal(br.reservations.length, 0);
  assert.match(br.output, /BUDGET BLOCKED/);
  console.log("  PASS forks budget: $1.20 cannot fund 3 x $0.50; refused before any container");

  const raceLedger = path.join(tmp, "atomic.jsonl");
  const held = reserveForks(raceLedger, { count: 2, estUsd: 0.5, budgetUsd: 2, ticket: "held" });
  assert.equal(held.ok, true);
  const denied = reserveForks(raceLedger, { count: 3, estUsd: 0.5, budgetUsd: 2, ticket: "denied" });
  assert.equal(denied.ok, false);
  assert.equal(readReservations(raceLedger).length, 2);
  for (const f of held.forks) releaseReservation(raceLedger, f.reservationId);
  console.log("  PASS forks atomic reservation: refused batch leaves no partial reservations");

  const all = fixture("all-fail", { barrier: 3, forks: [
    { ok: false, lines: 1 }, { ok: false, lines: 2 }, { ok: true, lines: 1, crash: true },
  ] });
  const ar = run(all, ["--forks", "3"]);
  assert.equal(ar.code, 1, ar.output);
  assert.equal(ar.starts.length, 3);
  assert.deepEqual(fs.readdirSync(path.join(all, "repo")), ["base.txt"]);
  assert.ok(fs.existsSync(path.join(all, "out/parked/fork-test/NOTES.md")));
  assert.equal(fs.readFileSync(path.join(all, "out/questions.md"), "utf8").trim().split("\n").length, 1);
  assert.equal(json(path.join(all, "out/result.json")).forks.winner, null);
  for (let i = 1; i <= 3; i++) assert.ok(fs.existsSync(path.join(all, "out/forks/fork-" + i + "/worker.diff")));
  assert.equal(ar.workers.length, 3);
  assert.equal(ar.reservations.length, 0);
  console.log("  PASS forks all-fail: ticket parked once, repository unchanged, fork artifacts kept");

  const ranked = fixture("ranked", {
    rejectReview: "reject-me",
    forks: [
      { ok: true, lines: 4 },
      { ok: true, lines: 2, marker: "reject-me" },
      { ok: true, lines: 3 },
    ],
  }, { forks: 3 });
  const rr = run(ranked, ["--queue", "QUEUE", "--review", "--concurrency", "3"]);
  assert.equal(rr.code, 0, rr.output);
  const selected = json(path.join(ranked, "out/fork-test/result.json")).forks;
  assert.equal(selected.winner, "fork-3");
  assert.deepEqual(rr.events.filter((e) => e.type === "review").map((e) => e.content.trim().split("\n").length), [2, 3]);
  assert.equal(selected.forks[1].review, "FAIL");
  console.log("  PASS ticket forks=3 in queue: smallest net diff reviewed first; rejected review falls back to next fork");

  const limited = fixture("limited", { forks: [
    { ok: true, lines: 1 }, { ok: true, lines: 2 }, { ok: true, lines: 3 },
  ] });
  const lr = run(limited, ["--forks", "3", "--concurrency", "1"]);
  assert.equal(lr.code, 0, lr.output);
  assert.deepEqual(
    lr.events.filter((e) => e.type.startsWith("worker-")).map((e) => e.type),
    ["worker-start", "worker-end", "worker-start", "worker-end", "worker-start", "worker-end"],
  );
  console.log("  PASS forks concurrency: --concurrency 1 runs at most one fork at a time");

  const invalid = fixture("invalid", mixed);
  const ir = run(invalid, ["--forks", "0"]);
  assert.notEqual(ir.code, 0);
  assert.equal(ir.events.length, 0);
  console.log("  PASS invalid --forks 0 refused");

  // Mutant: selecting among forks that failed gates must fail the winner assertion.
  const mutant = path.join(tmp, "mutant");
  fs.cpSync(path.dirname(self), path.join(mutant, "layers/2-agents"), { recursive: true });
  const mp = path.join(mutant, "layers/2-agents/orchestrate.mjs");
  const source = fs.readFileSync(mp, "utf8");
  const needle = "const ranked = forks.filter((f) => f.state && f.state.allPass).sort(compareForks);";
  assert.ok(source.includes(needle));
  fs.writeFileSync(mp, source.replace(needle, "const ranked = forks.filter((f) => f.state).sort(compareForks);"));
  assert.throws(() => expectOneWinner(fixture("mutant-run", mixed), mutant), assert.AssertionError);
  console.log("  CAUGHT mutant forks-ignore-failed-gates");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
