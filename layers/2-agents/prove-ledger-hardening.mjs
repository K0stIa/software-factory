#!/usr/bin/env node
// D1a proof: ledger reservations are charged once, limits cannot be raised by env or arguments,
// and a fork reservation can be claimed once. Each gate has a mutant on a temp copy of ledger.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ledgerSrc = fs.readFileSync(path.join(here, "ledger.mjs"), "utf8");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-ledger-hardening-"));
let failures = 0;
let copySeq = 0;

const cleanEnv = { ...process.env };
for (const k of ["SF_BUDGET_USD", "SF_MAX_RUNS", "SF_RESERVATION_TTL_MS"]) delete cleanEnv[k];

async function loadLedger(src = ledgerSrc) {
  const dir = path.join(root, "copy-" + copySeq++);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "ledger.mjs");
  fs.writeFileSync(file, src);
  return { mod: await import(pathToFileURL(file).href), file };
}

function tempLedger(name) {
  const dir = fs.mkdtempSync(path.join(root, name + "-"));
  return path.join(dir, "ledger.jsonl");
}

function rows(ledger) {
  if (!fs.existsSync(ledger)) return [];
  return fs.readFileSync(ledger, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

function resDir(ledger) {
  return ledger + ".reservations";
}

function resFiles(ledger) {
  return fs.existsSync(resDir(ledger)) ? fs.readdirSync(resDir(ledger)).filter((n) => n.endsWith(".json")) : [];
}

function ageReservation(ledger, id, ageMs, alsoCreated = true) {
  const p = path.join(resDir(ledger), id + ".json");
  const rec = JSON.parse(fs.readFileSync(p, "utf8"));
  rec.tsMs = Date.now() - ageMs;
  if (alsoCreated) rec.createdAtMs = rec.tsMs;
  fs.writeFileSync(p, JSON.stringify(rec) + "\n");
}

function committed(ledger) {
  return rows(ledger).filter((r) => r.kind !== "run-start").reduce((s, r) => s + Number(r.estUsd || 0), 0);
}

function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

function cli(ledgerFile, args, env = {}) {
  const r = spawnSync(process.execPath, [ledgerFile, ...args], { encoding: "utf8", env: { ...cleanEnv, ...env } });
  return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
}

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v == null) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v == null) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const S = (ms) => ms * 1000;

// Each check receives a loaded ledger module and its file path, and throws on failure.
const checks = {
  ttl(L) {
    const ledger = tempLedger("ttl");
    const live = L.mod.reserveBudget(ledger, { estUsd: 0.5, ticket: "t-live" });
    ageReservation(ledger, live.id, S(1800) + 1);
    L.mod.reserveBudget(ledger, { estUsd: 0.1, ticket: "t-other" });
    assert.ok(fs.existsSync(path.join(resDir(ledger), live.id + ".json")), "reservation aged 1800 s must stay active");
    assert.equal(rows(ledger).filter((r) => r.reaped).length, 0, "reservation aged 1800 s must not be reaped");
    const dead = L.mod.reserveBudget(ledger, { estUsd: 0.7, ticket: "t-dead", cli: "codex" });
    ageReservation(ledger, dead.id, S(4200) + 1000);
    L.mod.reserveBudget(ledger, { estUsd: 0.1, ticket: "t-other" });
    const reaped = rows(ledger).filter((r) => r.reservationId === dead.id && r.reaped);
    assert.equal(reaped.length, 1, "reservation older than 4200 s must be reaped into one committed row");
    assert.equal(reaped[0].estUsd, 0.7);
    assert.equal(reaped[0].ticket, "t-dead");
    assert.ok(!fs.existsSync(path.join(resDir(ledger), dead.id + ".json")), "reaped reservation file must be removed");
  },

  expiredCounted(L) {
    const ledger = tempLedger("expired");
    const r = L.mod.reserveBudget(ledger, { estUsd: 0.5 });
    ageReservation(ledger, r.id, S(5000));
    assert.equal(L.mod.readReservations(ledger).length, 1, "expired reservation must stay counted until reaped");
    assert.equal(L.mod.summarizeLedger(ledger).reservedUsd, 0.5);
  },

  reapLabels(L) {
    const ledger = tempLedger("labels");
    const f = L.mod.reserveForks(ledger, { count: 2, estUsd: 0.4, ticket: "t-fork" });
    for (const x of f.forks) ageReservation(ledger, x.reservationId, S(5000));
    L.mod.reserveBudget(ledger, { estUsd: 0.1 });
    const reaped = rows(ledger).filter((r) => r.reaped);
    assert.equal(reaped.length, 2);
    for (const r of reaped) {
      assert.equal(r.ticket, "t-fork", "reaped row must copy ticket");
      assert.ok(String(r.fork).startsWith("fork-"), "reaped row must copy fork");
      assert.equal(r.forkRun, f.runId, "reaped row must copy forkRun");
      assert.ok(r.reservationId, "reaped row must carry reservationId");
    }
  },

  lateRecord(L) {
    const ledger = tempLedger("late");
    const r = L.mod.reserveBudget(ledger, { estUsd: 0.5, ticket: "t-late" });
    ageReservation(ledger, r.id, S(5000));
    L.mod.reserveBudget(ledger, { estUsd: 0.1 });
    assert.equal(round6(committed(ledger)), 0.5);
    L.mod.recordRun({ estUsd: 0.8, ticket: "t-late" }, ledger, r.id);
    const forId = rows(ledger).filter((x) => x.reservationId === r.id).reduce((s, x) => s + x.estUsd, 0);
    assert.equal(round6(forId), 0.8, "late record above the cap must settle to the actual cost, got " + forId);
    L.mod.recordRun({ estUsd: 0.8, ticket: "t-late" }, ledger, r.id);
    const again = rows(ledger).filter((x) => x.reservationId === r.id).reduce((s, x) => s + x.estUsd, 0);
    assert.equal(round6(again), 0.8, "second late record must not charge again, got " + again);

    const low = tempLedger("late-low");
    const q = L.mod.reserveBudget(low, { estUsd: 0.5 });
    ageReservation(low, q.id, S(5000));
    L.mod.reserveBudget(low, { estUsd: 0.1 });
    L.mod.recordRun({ estUsd: 0.2 }, low, q.id);
    const lowId = rows(low).filter((x) => x.reservationId === q.id).reduce((s, x) => s + x.estUsd, 0);
    assert.equal(round6(lowId), 0.5, "late record below the cap keeps the reaped cap (fail closed), got " + lowId);
  },

  lateFirstRecord(L) {
    const ledger = tempLedger("late-first");
    const r = L.mod.reserveBudget(ledger, { estUsd: 0.5 });
    ageReservation(ledger, r.id, S(5000));
    L.mod.recordRun({ estUsd: 0.1 }, ledger, r.id);
    assert.equal(round6(committed(ledger)), 0.1, "first record of its own expired reservation is billed actual");
    assert.equal(resFiles(ledger).length, 0);
  },

  crashLeftovers(L) {
    const ledger = tempLedger("crash");
    const r = L.mod.reserveBudget(ledger, { estUsd: 0.5 });
    const p = path.join(resDir(ledger), r.id + ".json");
    const rec = JSON.parse(fs.readFileSync(p, "utf8"));
    ageReservation(ledger, r.id, S(5000));
    const aged = JSON.parse(fs.readFileSync(p, "utf8"));
    fs.appendFileSync(ledger, JSON.stringify({ ts: new Date().toISOString(), estUsd: 0.5, reservationId: r.id, reaped: true, ticket: null }) + "\n");
    fs.writeFileSync(p, JSON.stringify({ ...aged }) + "\n");
    assert.equal(L.mod.summarizeLedger(ledger).totalUsd, 0.5, "row plus leftover file must not be counted twice");
    L.mod.reserveBudget(ledger, { estUsd: 0.1 });
    assert.equal(rows(ledger).filter((x) => x.reservationId === r.id && x.reaped).length, 1, "reaper must not append a second reaped row");
    assert.ok(!fs.existsSync(p), "leftover reservation file must be removed");
    void rec;

    const dup = tempLedger("crash-record");
    const d = L.mod.reserveBudget(dup, { estUsd: 0.5 });
    const dp = path.join(resDir(dup), d.id + ".json");
    const drec = fs.readFileSync(dp, "utf8");
    L.mod.recordRun({ estUsd: 0.3 }, dup, d.id);
    fs.writeFileSync(dp, drec);
    L.mod.recordRun({ estUsd: 0.3 }, dup, d.id);
    const total = rows(dup).filter((x) => x.reservationId === d.id).reduce((s, x) => s + x.estUsd, 0);
    assert.equal(round6(total), 0.3, "record repeated after a crash before release must not charge again, got " + total);
    assert.ok(!fs.existsSync(dp));
  },

  duplicateRecord(L) {
    const ledger = tempLedger("dup");
    const r = L.mod.reserveBudget(ledger, { estUsd: 0.5 });
    L.mod.recordRun({ estUsd: 0.3 }, ledger, r.id);
    L.mod.recordRun({ estUsd: 0.3 }, ledger, r.id);
    const total = rows(ledger).filter((x) => x.reservationId === r.id).reduce((s, x) => s + x.estUsd, 0);
    assert.equal(round6(total), 0.3, "repeated record of a released reservation must not charge again, got " + total);
  },

  caps(L) {
    const preload = (ledger) => fs.writeFileSync(ledger, JSON.stringify({ estUsd: 99.9 }) + "\n");
    let ledger = tempLedger("cap-env");
    preload(ledger);
    let res = withEnv({ SF_BUDGET_USD: "1000", SF_MAX_RUNS: null }, () => L.mod.reserveBudget(ledger, { estUsd: 0.5 }));
    assert.equal(res.ok, false, "SF_BUDGET_USD=1000 must not raise the cap above $100");
    ledger = tempLedger("cap-arg");
    preload(ledger);
    res = withEnv({ SF_BUDGET_USD: null }, () => L.mod.reserveBudget(ledger, { estUsd: 0.5, budgetUsd: 1000 }));
    assert.equal(res.ok, false, "--budget-usd 1000 must not raise the cap above $100");
    ledger = tempLedger("cap-low");
    fs.writeFileSync(ledger, JSON.stringify({ estUsd: 9.8 }) + "\n");
    res = withEnv({ SF_BUDGET_USD: "10" }, () => L.mod.reserveBudget(ledger, { estUsd: 0.5 }));
    assert.equal(res.ok, false, "SF_BUDGET_USD=10 must still lower the cap to $10");
    ledger = tempLedger("cap-low-ok");
    res = withEnv({ SF_BUDGET_USD: "10" }, () => L.mod.reserveBudget(ledger, { estUsd: 0.5 }));
    assert.equal(res.ok, true, "spend under a lowered cap must be admitted");

    for (const [args, env, label] of [
      [["--budget-usd", "0"], {}, "--budget-usd 0"],
      [[], { SF_BUDGET_USD: "0" }, "SF_BUDGET_USD=0"],
      [[], { SF_MAX_RUNS: "0" }, "SF_MAX_RUNS=0"],
      [[], { SF_BUDGET_USD: "abc" }, "SF_BUDGET_USD=abc"],
      [[], { SF_BUDGET_USD: " " }, "SF_BUDGET_USD=whitespace"],
      [[], { SF_MAX_RUNS: " " }, "SF_MAX_RUNS=whitespace"],
    ]) {
      ledger = tempLedger("closed");
      const c = cli(L.file, ["--ledger", ledger, "--est-usd", "0.1", "--reserve", ...args], env);
      assert.equal(c.code, 2, label + " must keep the gate closed, got exit " + c.code + " " + c.out);
    }
    ledger = tempLedger("nan-arg");
    const c = cli(L.file, ["--ledger", ledger, "--budget-usd", "abc", "--est-usd", "0.1", "--reserve"], { SF_BUDGET_USD: "10" });
    assert.equal(JSON.parse(c.out.trim().split("\n").pop()).summary.budgetUsd, 10, "non-numeric --budget-usd falls through to SF_BUDGET_USD");

    ledger = tempLedger("runs");
    fs.writeFileSync(ledger, Array.from({ length: 200 }, () => JSON.stringify({ estUsd: 0.001 })).join("\n") + "\n");
    res = withEnv({ SF_MAX_RUNS: "1000", SF_BUDGET_USD: null }, () => L.mod.reserveBudget(ledger, { estUsd: 0.01 }));
    assert.equal(res.ok, false, "SF_MAX_RUNS=1000 must not raise the run-count cap above 200");
  },

  runCount(L) {
    const ledger = tempLedger("runcount");
    const r = L.mod.reserveBudget(ledger, { estUsd: 0.5 });
    ageReservation(ledger, r.id, S(5000));
    L.mod.reserveBudget(ledger, { estUsd: 0.1 });
    L.mod.recordRun({ estUsd: 0.9 }, ledger, r.id);
    const s = L.mod.summarizeLedger(ledger);
    assert.equal(s.committedRuns, 1, "reaped row counts as a run, its settlement does not, got " + s.committedRuns);
  },

  claim(L) {
    const ledger = tempLedger("claim");
    const f = L.mod.reserveForks(ledger, { count: 1, estUsd: 0.4, ticket: "t-claim" });
    const id = f.forks[0].reservationId;
    const first = L.mod.claimForkReservation(ledger, id);
    assert.equal(first.ok, true, "first claim must succeed");
    assert.equal(first.estUsd, 0.4, "claim result must keep estUsd");
    const second = L.mod.claimForkReservation(ledger, id);
    assert.equal(second.ok, false, "second claim must be rejected");
    assert.deepEqual(resFiles(ledger), [id + ".json"], "claimed reservation must stay <id>.json");
    assert.equal(L.mod.readReservations(ledger).length, 1, "claimed reservation must stay counted");
    L.mod.recordRun({ estUsd: 0.2 }, ledger, id);
    const rec = rows(ledger).find((x) => x.reservationId === id);
    assert.equal(rec.fork, "fork-1", "recordRun must copy fork labels from the claimed reservation");
    assert.equal(rec.forkRun, f.runId);
  },

  claimedRelease(L) {
    const ledger = tempLedger("claimed-release");
    const f = L.mod.reserveForks(ledger, { count: 2, estUsd: 0.4, ticket: "t-rel" });
    L.mod.claimForkReservation(ledger, f.forks[0].reservationId);
    for (const x of f.forks) L.mod.releaseReservation(ledger, x.reservationId);
    const charged = rows(ledger).filter((x) => x.released);
    assert.equal(charged.length, 1, "claimed fork released without a record is charged at its cap");
    assert.equal(charged[0].estUsd, 0.4);
    assert.equal(resFiles(ledger).length, 0);
  },

  runAttribution(L) {
    const ledger = tempLedger("attrib");
    L.mod.markLedgerRun(ledger);
    const f = L.mod.reserveForks(ledger, { count: 1, estUsd: 0.4, ticket: "t-attr" });
    const id = f.forks[0].reservationId;
    // Run 2 starts 5000 s ago; the reservation was created 6000 s ago, before run 2.
    const marker2 = Date.now() - S(5000);
    L.mod.markLedgerRun(ledger);
    const lines = rows(ledger);
    let seen = 0;
    for (const r of lines) if (r.kind === "run-start" && ++seen === 2) r.ts = new Date(marker2).toISOString();
    fs.writeFileSync(ledger, lines.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const rp = path.join(resDir(ledger), id + ".json");
    const rrec = JSON.parse(fs.readFileSync(rp, "utf8"));
    rrec.createdAtMs = marker2 - S(1000);
    // A heartbeat refreshed tsMs, so expiry (tsMs 4300 s ago) is after the run-2 marker.
    rrec.tsMs = L.refreshFirst ? Date.now() - S(4300) : Date.now() - S(4500);
    fs.writeFileSync(rp, JSON.stringify(rrec) + "\n");
    L.mod.reserveBudget(ledger, { estUsd: 0.1 });
    assert.equal(rows(ledger).filter((r) => r.reaped && r.reservationId === id).length, 1, "reservation must be reaped after the new run started");
    assert.equal(L.mod.spendForTicket(ledger, "t-attr"), 0, "reaped spend reserved in an earlier run must not count for the new run's ticket");
    assert.ok(L.mod.summarizeLedger(ledger).committedUsd >= 0.4, "global cap still counts the reaped spend");
  },

  refresh(L) {
    const ledger = tempLedger("refresh");
    const r = L.mod.reserveBudget(ledger, { estUsd: 0.5 });
    ageReservation(ledger, r.id, S(3000));
    const before = JSON.parse(fs.readFileSync(path.join(resDir(ledger), r.id + ".json"), "utf8"));
    const ok = L.mod.refreshReservations(ledger, [r.id]);
    assert.deepEqual(ok.refreshed, [r.id]);
    const after = JSON.parse(fs.readFileSync(path.join(resDir(ledger), r.id + ".json"), "utf8"));
    assert.ok(after.tsMs > before.tsMs, "refresh must update tsMs");
    assert.equal(after.createdAtMs, before.createdAtMs, "refresh must keep createdAtMs");
    ageReservation(ledger, r.id, S(5000), false);
    const exp = L.mod.refreshReservations(ledger, [r.id, "nope"]);
    assert.deepEqual(exp.refreshed, []);
    assert.deepEqual(exp.missing, [r.id, "nope"], "expired reservation must not be revived");
    const c = cli(L.file, ["--ledger", ledger, "--refresh", "nope"]);
    assert.equal(c.code, 2, "--refresh of a missing id exits 2");
  },
};

const mutants = [
  { name: "ttl-1800", from: "export const RESERVATION_TTL_MS = 4_200_000;", to: "export const RESERVATION_TTL_MS = 1_800_000;", check: "ttl" },
  { name: "read-filters-expired", from: "      if (recordedIds && recordedIds.has(rec.id)) continue;", to: "      if (Date.now() - Number(rec.tsMs || 0) > RESERVATION_TTL_MS) continue;\n      if (recordedIds && recordedIds.has(rec.id)) continue;", check: "expiredCounted" },
  { name: "reaper-deletes", from: "      appendRow(full, chargedRow(rec, { reaped: true }));", to: "", check: "ttl" },
  { name: "reaped-row-drops-labels", from: "    ...(rec.fork ? { fork: rec.fork } : {}),\n    ...(rec.forkRun ? { forkRun: rec.forkRun } : {}),\n    ...extra,", to: "    ...extra,", check: "reapLabels" },
  { name: "no-existing-row-check", from: "    if (rowsForReservation(rows, rec.id).length === 0) {", to: "    if (true) {", check: "crashLeftovers" },
  { name: "no-reservation-id-check", from: "    if (prior.length > 0) {", to: "    if (prior.length > 0 && (prior[0].reaped || prior[0].released) && false) {", check: "lateRecord" },
  { name: "late-record-appends-actual", from: "        estUsd: Math.max(0, Math.round((estUsd - committed) * MICRO) / MICRO),", to: "        estUsd: estUsd,", check: "lateRecord" },
  { name: "no-duplicate-check", from: "    if (prior.length > 0) {", to: "    if (prior.some((p) => p.reaped || p.released)) {", check: "duplicateRecord" },
  { name: "reap-own-reservation", from: "    reapExpiredReservationsLocked(full, reservationId);", to: "    reapExpiredReservationsLocked(full);", check: "lateFirstRecord" },
  { name: "env-cap-1000", from: "  return Math.min(HARD_MAX_BUDGET_USD, Math.max(0, env.value));", to: "  return Math.max(0, env.value);", check: "caps" },
  { name: "arg-cap-1000", from: "    return Math.min(HARD_MAX_BUDGET_USD, Math.max(0, Number(override)));", to: "    return Math.max(0, Number(override));", check: "caps" },
  { name: "max-runs-unclamped", from: "  return Math.min(HARD_MAX_RUNS, Math.max(0, Math.floor(env.value)));", to: "  return Math.max(0, Math.floor(env.value));", check: "caps" },
  { name: "zero-cap-opens", from: "    return Math.min(HARD_MAX_BUDGET_USD, Math.max(0, Number(override)));", to: "    return Number(override) > 0 ? Math.min(HARD_MAX_BUDGET_USD, Number(override)) : HARD_MAX_BUDGET_USD;", check: "caps" },
  { name: "whitespace-env-opens", from: '  if (raw == null || String(raw) === "") return { set: false };', to: '  if (raw == null || String(raw).trim() === "") return { set: false };', check: "caps" },
  { name: "settlement-counts-as-run", from: "  const committedRuns = rows.filter((r) => !isSettlement(r) && r.status !== \"cost_recorded\").length;", to: "  const committedRuns = rows.length;", check: "runCount" },
  { name: "double-claim", from: '    if (rec.claimed === true) return { ok: false, reason: "fork reservation already claimed" };', to: "", check: "claim" },
  { name: "rename-not-json", from: "  fs.renameSync(tmp, reservationFile(filePath, id));\n}\n\nfunction reservedAt", to: "  fs.renameSync(tmp, reservationFile(filePath, id).replace(/\\.json$/, \".claimed\"));\n}\n\nfunction reservedAt", check: "claim" },
  { name: "claimed-release-drops-charge", from: "  if (rec && rec.claimed === true && rowsForReservation(readLedger(full), id).length === 0) {", to: "  if (false) {", check: "claimedRelease" },
  { name: "ticket-spend-cross-run", from: "    if (late && runStartMs != null && Number.isFinite(Number(r.reservedAtMs)) && Number(r.reservedAtMs) < runStartMs) continue;", to: "", check: "runAttribution" },
  { name: "reserved-at-from-ts", from: "  return Number(rec.createdAtMs || rec.tsMs || Date.now());", to: "  return Number(rec.tsMs || Date.now());", check: "runAttribution", refreshBeforeReap: true },
];

async function runChecks(L, only = null) {
  const names = only ? [only] : Object.keys(checks);
  for (const n of names) checks[n](L);
}

const head = await loadLedger();
for (const n of Object.keys(checks)) {
  try {
    withEnv({ SF_BUDGET_USD: null, SF_MAX_RUNS: null }, () => checks[n](head));
    console.log("  PASS " + n);
  } catch (err) {
    failures++;
    console.log("  FAIL " + n + ": " + (err && err.message ? err.message.split("\n")[0] : err));
  }
}

for (const m of mutants) {
  const mutated = ledgerSrc.replace(m.from, m.to);
  if (mutated === ledgerSrc) {
    failures++;
    console.log("  SURVIVED mutant " + m.name + ": replacement did not apply");
    continue;
  }
  const L = await loadLedger(mutated);
  if (m.refreshBeforeReap) L.refreshFirst = true;
  try {
    withEnv({ SF_BUDGET_USD: null, SF_MAX_RUNS: null }, () => checks[m.check](L));
    failures++;
    console.log("  SURVIVED mutant " + m.name + ": check " + m.check + " passed");
  } catch (err) {
    console.log("  CAUGHT mutant " + m.name + ": " + String(err && err.message ? err.message : err).split("\n")[0]);
  }
}

fs.rmSync(root, { recursive: true, force: true });
if (failures === 0) {
  console.log("prove-ledger-hardening: ALL PASS");
  process.exit(0);
}
console.log("prove-ledger-hardening: FAIL (" + failures + ")");
process.exit(1);
