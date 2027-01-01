#!/usr/bin/env node
// Budget ledger: tracks agent runs and estimated API-equivalent USD cost.
// Enforces a hard cap atomically before any new agent run starts (safe under concurrent workers).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_LEDGER = process.env.SF_LEDGER || "evidence/ledger.jsonl";
// Hard maxima. Environment variables and arguments may lower these limits, never raise them.
const HARD_MAX_BUDGET_USD = 100;
const HARD_MAX_RUNS = 200;
export const DEFAULT_BUDGET_USD = HARD_MAX_BUDGET_USD;
export const DEFAULT_MAX_RUNS = HARD_MAX_RUNS;

const MICRO = 1_000_000;
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 10_000;
// 4200 s = the 3600 s maximum session timeout + a 600 s margin, so a live session is not reaped.
export const RESERVATION_TTL_MS = 4_200_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function toMicro(usd) {
  return Math.round(Number(usd || 0) * MICRO);
}

// Unset or empty env means "not set". Any other present value that is not a positive number
// (whitespace, text) closes the gate (0), as Number(" ") === 0 did before.
function envLimit(name) {
  const raw = process.env[name];
  if (raw == null || String(raw) === "") return { set: false };
  const n = Number(raw);
  return { set: true, value: Number.isFinite(n) ? n : 0 };
}

function effectiveBudgetUsd(override) {
  if (override != null && Number.isFinite(Number(override))) {
    return Math.min(HARD_MAX_BUDGET_USD, Math.max(0, Number(override)));
  }
  const env = envLimit("SF_BUDGET_USD");
  if (!env.set) return HARD_MAX_BUDGET_USD;
  return Math.min(HARD_MAX_BUDGET_USD, Math.max(0, env.value));
}

function effectiveMaxRuns() {
  const env = envLimit("SF_MAX_RUNS");
  if (!env.set) return HARD_MAX_RUNS;
  return Math.min(HARD_MAX_RUNS, Math.max(0, Math.floor(env.value)));
}

function isSettlement(row) {
  return Boolean(row && (row.settledAfterReap || row.duplicate));
}

function rowsForReservation(rows, id) {
  return rows.filter((r) => r && r.reservationId === id);
}

function reservationFile(filePath, id) {
  return path.join(reservationsDir(filePath), id + ".json");
}

function readReservationFile(filePath, id) {
  try {
    return JSON.parse(fs.readFileSync(reservationFile(filePath, id), "utf8"));
  } catch {
    return null;
  }
}

function writeReservationFile(filePath, id, rec) {
  const dir = reservationsDir(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, id + ".json.tmp." + process.pid);
  fs.writeFileSync(tmp, JSON.stringify(rec) + "\n");
  fs.renameSync(tmp, reservationFile(filePath, id));
}

function reservedAt(rec) {
  return Number(rec.createdAtMs || rec.tsMs || Date.now());
}

// A reservation whose owner died is charged at its reserved cap instead of being dropped.
function chargedRow(rec, extra) {
  return {
    ts: new Date().toISOString(),
    cli: rec.cli || "unknown",
    model: rec.model || "default",
    role: rec.role || "adhoc",
    ticket: rec.ticket || null,
    tokens: 0,
    estUsd: Number(rec.estUsd || 0),
    exitCode: 137,
    estimated: true,
    reservationId: rec.id,
    reservedAtMs: reservedAt(rec),
    ...(rec.fork ? { fork: rec.fork } : {}),
    ...(rec.forkRun ? { forkRun: rec.forkRun } : {}),
    ...extra,
  };
}

function appendRow(full, row) {
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.appendFileSync(full, JSON.stringify(row) + "\n");
}

// Caller holds the ledger lock. Append first, then delete, so a crash in between over-counts
// only until the next mutation, which removes a file whose id already has a row.
function reapExpiredReservationsLocked(full, skipId = null) {
  const dir = reservationsDir(full);
  if (!fs.existsSync(dir)) return;
  const now = Date.now();
  let rows = null;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const p = path.join(dir, name);
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      continue;
    }
    if (now - Number(rec.tsMs || 0) <= RESERVATION_TTL_MS) continue;
    if (skipId && rec.id === skipId) continue;
    if (rows === null) rows = readLedger(full);
    if (rowsForReservation(rows, rec.id).length === 0) {
      appendRow(full, chargedRow(rec, { reaped: true }));
      rows.push({ reservationId: rec.id });
    }
    fs.rmSync(p, { force: true });
  }
}

function sleepMs(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function reservationsDir(filePath) {
  return path.resolve(filePath) + ".reservations";
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function readLockMeta(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
}

function withLedgerLock(filePath, fn) {
  const full = path.resolve(filePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const lockPath = full + ".lock";
  const takeoverPath = lockPath + ".takeover";
  const token = crypto.randomBytes(8).toString("hex");
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, ts: Date.now() }) + "\n");
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          const holder = readLockMeta(lockPath);
          const holderAlive = holder && isPidAlive(holder.pid);
          if (!holderAlive) {
            let tfd = null;
            let removed = false;
            try {
              tfd = fs.openSync(takeoverPath, "wx", 0o600);
              const cur = readLockMeta(lockPath);
              const curStillOld = !holder && !cur && (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS);
              const sameDead = curStillOld || (holder && cur && cur.token === holder.token && !isPidAlive(cur.pid));
              if (sameDead) {
                fs.rmSync(lockPath, { force: true });
                removed = true;
              }
            } catch (terr) {
              if (terr.code === "EEXIST") {
                try {
                  if (Date.now() - fs.statSync(takeoverPath).mtimeMs > LOCK_STALE_MS) {
                    fs.rmSync(takeoverPath, { force: true });
                  }
                } catch {}
              }
            } finally {
              if (tfd !== null) {
                try { fs.closeSync(tfd); } catch {}
                fs.rmSync(takeoverPath, { force: true });
              }
            }
            if (removed) continue;
          }
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for ledger lock: " + lockPath);
      }
      sleepMs(10);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    const cur = readLockMeta(lockPath);
    if (cur && cur.token === token) fs.rmSync(lockPath, { force: true });
  }
}

export function readLedger(filePath = DEFAULT_LEDGER) {
  if (!fs.existsSync(filePath)) return [];
  const text = fs.readFileSync(filePath, "utf8");
  if (!text.trim()) return [];
  const rows = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      process.stderr.write("WARN ledger: skipping malformed JSONL line " + (i + 1) + " in " + filePath + "\n");
    }
  }
  return rows;
}

// Read-only. Expired reservations stay counted until a locked mutation reaps them into a row.
export function readReservations(filePath = DEFAULT_LEDGER, recordedIds = null) {
  const dir = reservationsDir(filePath);
  if (!fs.existsSync(dir)) return [];
  const active = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const p = path.join(dir, name);
    try {
      const rec = JSON.parse(fs.readFileSync(p, "utf8"));
      if (recordedIds && recordedIds.has(rec.id)) continue;
      active.push(rec);
    } catch {
      // ignore transient or corrupt reservation file
    }
  }
  return active;
}

// An unknown cost stays unknown until a later cost_recorded row for the same ticket.
// run-start markers do not clear it: a new run does not reveal what was spent.
export function unknownCostTickets(rows) {
  const open = new Set();
  for (const r of rows) {
    if (!r) continue;
    if (r.status === "cost_unknown") open.add(r.ticket ?? null);
    else if (r.status === "cost_recorded" && typeof r.estUsd === "number" && Number.isFinite(r.estUsd) && r.estUsd >= 0) open.delete(r.ticket ?? null);
  }
  return [...open];
}

function unknownCostReason(tickets) {
  return "cost unknown for ticket " + tickets.join(", ") + "; record the actual cost with ledger.mjs --settle-cost";
}

export function summarizeLedger(filePath = DEFAULT_LEDGER, budgetUsdOverride = null) {
  const reservationFiles = readReservations(filePath);
  const rows = readLedger(filePath).filter((r) => r.kind !== "run-start");
  const recordedIds = new Set(rows.filter((r) => r.reservationId).map((r) => r.reservationId));
  const reservations = reservationFiles.filter((r) => !recordedIds.has(r.id));
  let committedMicro = 0;
  let totalTokens = 0;
  for (const r of rows) {
    committedMicro += toMicro(r.estUsd);
    totalTokens += Number(r.tokens || 0);
  }
  let reservedMicro = 0;
  for (const res of reservations) {
    reservedMicro += toMicro(res.estUsd);
  }
  const budgetUsd = effectiveBudgetUsd(budgetUsdOverride);
  const maxRuns = effectiveMaxRuns();
  const totalMicro = committedMicro + reservedMicro;
  const committedRuns = rows.filter((r) => !isSettlement(r) && r.status !== "cost_recorded").length;
  const summary = {
    runs: committedRuns + reservations.length,
    committedRuns,
    activeReservations: reservations.length,
    totalTokens,
    committedUsd: Math.round((committedMicro / MICRO) * 10000) / 10000,
    reservedUsd: Math.round((reservedMicro / MICRO) * 10000) / 10000,
    totalUsd: Math.round((totalMicro / MICRO) * 10000) / 10000,
    budgetUsd,
    maxRuns,
  };
  const unknown = unknownCostTickets(rows);
  if (unknown.length > 0) {
    return { ...summary, status: "cost_unknown", unknownCostTickets: unknown, knownUsd: summary.committedUsd, committedUsd: null, totalUsd: null };
  }
  return summary;
}

export function checkBudget(filePath = DEFAULT_LEDGER, budgetUsdOverride = null, estUsd = 0) {
  const s = summarizeLedger(filePath, budgetUsdOverride);
  if (s.status === "cost_unknown") return { ok: false, reason: unknownCostReason(s.unknownCostTickets), summary: s };
  const spentMicro = toMicro(s.committedUsd) + toMicro(s.reservedUsd);
  const capMicro = toMicro(s.budgetUsd);
  const estMicro = toMicro(estUsd);
  if (estMicro > 0) {
    if (spentMicro + estMicro > capMicro) {
      return {
        ok: false,
        reason: "budget cap would be exceeded ($" + s.totalUsd + " + $" + estUsd + " > $" + s.budgetUsd + ")",
        summary: s,
      };
    }
  } else if (spentMicro >= capMicro) {
    return { ok: false, reason: "budget cap reached ($" + s.totalUsd + " >= $" + s.budgetUsd + ")", summary: s };
  }
  if (s.runs >= s.maxRuns) {
    return { ok: false, reason: "run-count cap reached (" + s.runs + " >= " + s.maxRuns + ")", summary: s };
  }
  return { ok: true, summary: s };
}

export function reserveBudget(filePath = DEFAULT_LEDGER, opts = {}) {
  const estUsd = typeof opts.estUsd === "number" && Number.isFinite(opts.estUsd) && opts.estUsd > 0
    ? opts.estUsd
    : 0.05;
  const budgetUsdOverride = opts.budgetUsd ?? null;
  return withLedgerLock(filePath, () => {
    reapExpiredReservationsLocked(path.resolve(filePath));
    const check = checkBudget(filePath, budgetUsdOverride, estUsd);
    if (!check.ok) return { ok: false, reason: check.reason, summary: check.summary };
    const dir = reservationsDir(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const id = Date.now() + "-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
    const rec = {
      id,
      tsMs: Date.now(),
      createdAtMs: Date.now(),
      estUsd,
      cli: opts.cli || "unknown",
      model: opts.model || "default",
      role: opts.role || "adhoc",
      ticket: opts.ticket || null,
    };
    const tmp = path.join(dir, ".tmp-" + id);
    const dst = path.join(dir, id + ".json");
    fs.writeFileSync(tmp, JSON.stringify(rec) + "\n");
    fs.renameSync(tmp, dst);
    return { ok: true, id, estUsd, summary: summarizeLedger(filePath, budgetUsdOverride) };
  });
}

// Reserve the full budget of every fork under one lock, or reserve nothing.
export function reserveForks(filePath, { count, estUsd, budgetUsd = null, ticket, cli, model }) {
  return withLedgerLock(filePath, () => {
    reapExpiredReservationsLocked(path.resolve(filePath));
    const total = Math.round(estUsd * count * MICRO) / MICRO;
    const check = checkBudget(filePath, budgetUsd, total);
    if (!check.ok) return { ok: false, reason: check.reason };
    if (check.summary.runs + count > check.summary.maxRuns) {
      return { ok: false, reason: "run-count cap would be exceeded (" + check.summary.runs + " + " + count + " > " + check.summary.maxRuns + ")" };
    }
    const dir = reservationsDir(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const runId = crypto.randomBytes(6).toString("hex");
    const forks = [];
    try {
      for (let i = 1; i <= count; i++) {
        const id = Date.now() + "-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
        const fork = "fork-" + i;
        const rec = { id, tsMs: Date.now(), createdAtMs: Date.now(), estUsd, cli: cli || "claude", model: model || "default", role: "worker", ticket, fork, forkRun: runId };
        forks.push({ index: i, id: fork, reservationId: id, runId });
        fs.writeFileSync(path.join(dir, id + ".json"), JSON.stringify(rec) + "\n");
      }
    } catch (err) {
      for (const f of forks) fs.rmSync(path.join(dir, f.reservationId + ".json"), { force: true });
      throw err;
    }
    return { ok: true, forks, runId };
  });
}

// Heartbeat for a live session. Refreshes only reservations that are present and not expired;
// an expired or reaped reservation is never revived.
export function refreshReservations(filePath, ids) {
  return withLedgerLock(filePath, () => {
    const full = path.resolve(filePath);
    reapExpiredReservationsLocked(full);
    const now = Date.now();
    const refreshed = [];
    const missing = [];
    for (const id of ids) {
      const rec = readReservationFile(full, id);
      if (!rec || now - Number(rec.tsMs || 0) > RESERVATION_TTL_MS) {
        missing.push(id);
        continue;
      }
      rec.tsMs = now;
      writeReservationFile(full, id, rec);
      refreshed.push(id);
    }
    return { refreshed, missing };
  });
}

// A fork reservation can be claimed once. The claim is rewritten in place on <id>.json,
// so the reservation stays counted and keeps its fork labels.
export function claimForkReservation(filePath, id, budgetUsd = null) {
  return withLedgerLock(filePath, () => {
    const full = path.resolve(filePath);
    reapExpiredReservationsLocked(full);
    const rec = readReservationFile(full, id);
    const expired = rec && Date.now() - Number(rec.tsMs || 0) > RESERVATION_TTL_MS;
    if (!rec || !rec.fork || expired || rowsForReservation(readLedger(full), id).length > 0) {
      return { ok: false, reason: "fork reservation is missing or expired" };
    }
    if (rec.claimed === true) return { ok: false, reason: "fork reservation already claimed" };
    const unknown = unknownCostTickets(readLedger(full));
    if (unknown.length > 0) return { ok: false, reason: unknownCostReason(unknown) };
    writeReservationFile(full, id, { ...rec, claimed: true });
    return { ok: true, id, estUsd: rec.estUsd, summary: summarizeLedger(filePath, budgetUsd) };
  });
}

function releaseReservationLocked(full, id) {
  const rec = readReservationFile(full, id);
  // A claimed fork that never recorded its run was killed mid-session: charge its cap.
  if (rec && rec.claimed === true && rowsForReservation(readLedger(full), id).length === 0) {
    appendRow(full, chargedRow(rec, { released: true }));
  }
  fs.rmSync(reservationFile(full, id), { force: true });
}

export function releaseReservation(filePath = DEFAULT_LEDGER, id = null) {
  if (!id) return;
  const full = path.resolve(filePath);
  withLedgerLock(full, () => {
    reapExpiredReservationsLocked(full);
    releaseReservationLocked(full, id);
  });
}

export function estimateUsd(tokens) {
  // Conservative API-equivalent estimate: $0.015 per 1k tokens, $0.05 floor per run.
  if (tokens > 0) return Math.max(0.05, Math.round((tokens / 1000) * 0.015 * 10000) / 10000);
  return 0.05;
}

export function recordRun(entry, filePath = DEFAULT_LEDGER, reservationId = null) {
  const full = path.resolve(filePath);
  const tokens = Number(entry.tokens || 0);
  const estUsd = typeof entry.estUsd === "number" && Number.isFinite(entry.estUsd) && entry.estUsd >= 0
    ? Math.round(entry.estUsd * 1000000) / 1000000
    : estimateUsd(tokens);
  const row = {
    ts: new Date().toISOString(),
    ...(reservationId ? { reservationId } : {}),
    cli: entry.cli || "unknown",
    model: entry.model || "default",
    role: entry.role || "adhoc",
    ticket: entry.ticket || null,
    tokens,
    estUsd,
    exitCode: entry.exitCode ?? 0,
    ...(entry.timedOut ? { timedOut: true } : {}),
    ...(entry.estimated ? { estimated: true } : {}),
    ...(entry.fork ? { fork: entry.fork } : {}),
    ...(entry.forkRun ? { forkRun: entry.forkRun } : {}),
    ...(entry.status === "cost_unknown" ? { status: "cost_unknown", tokens: null, estUsd: null } : {}),
  };
  return withLedgerLock(full, () => {
    // The reservation being recorded is settled at its actual cost, even if it expired.
    reapExpiredReservationsLocked(full, reservationId);
    const held = reservationId ? readReservationFile(full, reservationId) : null;
    const prior = reservationId ? rowsForReservation(readLedger(full), reservationId) : [];
    if (prior.length > 0) {
      // Already charged (reaped, released, or recorded before a crash): add only the excess.
      const base = prior[0];
      const committed = prior.reduce((sum, r) => sum + Number(r.estUsd || 0), 0);
      const settle = {
        ...row,
        tokens: 0,
        estUsd: Math.max(0, Math.round((estUsd - committed) * MICRO) / MICRO),
        ...(base.reaped || base.released ? { settledAfterReap: true } : { duplicate: true }),
        reservedAtMs: base.reservedAtMs,
      };
      if (!settle.fork && base.fork) { settle.fork = base.fork; settle.forkRun = base.forkRun; }
      if (!settle.ticket && base.ticket) settle.ticket = base.ticket;
      appendRow(full, settle);
      if (held) fs.rmSync(reservationFile(full, reservationId), { force: true });
      return settle;
    }
    if (held) row.reservedAtMs = reservedAt(held);
    // A fork reservation carries its fork labels; copy them onto the recorded run.
    if (held && held.fork && !row.fork) {
      row.fork = held.fork; row.forkRun = held.forkRun;
    }
    appendRow(full, row);
    if (reservationId) fs.rmSync(reservationFile(full, reservationId), { force: true });
    return row;
  });
}

// Close every open unknown cost of one ticket by appending its actual cost.
export function settleCost(filePath, ticket, actualUsd) {
  if (!ticket) return { ok: false, reason: "--settle-cost requires --ticket" };
  if (typeof actualUsd !== "number" || !Number.isFinite(actualUsd) || actualUsd < 0) {
    return { ok: false, reason: "--settle-cost requires --actual-usd with a finite number >= 0" };
  }
  return withLedgerLock(filePath, () => {
    const full = path.resolve(filePath);
    if (!unknownCostTickets(readLedger(full)).includes(ticket)) {
      return { ok: false, reason: "no open unknown cost for ticket " + ticket };
    }
    const usd = Math.round(actualUsd * MICRO) / MICRO;
    const row = { ts: new Date().toISOString(), cli: "project", model: "project", role: "project-cost", ticket, tokens: 0, estUsd: usd, actualUsd: usd, exitCode: 0, status: "cost_recorded" };
    appendRow(full, row);
    return { ok: true, row };
  });
}

// CLI mode: node ledger.mjs --settle-cost --ticket id --actual-usd num [--ledger path]
// CLI mode: node ledger.mjs [--ledger path] [--budget-usd num] [--est-usd num] [--check|check] [--reserve]
if (import.meta.url === "file://" + process.argv[1]) {
  const args = process.argv.slice(2);
  let ledgerPath = DEFAULT_LEDGER;
  let budgetOverride = null;
  let estUsd = 0;
  let doCheck = false;
  let doReserve = false;
  let doRecord = false;
  let claimId = null;
  let refreshId = null;
  let reservationId = null;
  let ticket = null;
  let cli = "unknown";
  let model = "default";
  let role = "worker";
  let exitCode = 0;
  let tokens = 0;
  let estimated = false;
  let doSettleCost = false;
  let actualUsd = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--ledger") ledgerPath = args[++i];
    else if (args[i] === "--budget-usd") budgetOverride = Number(args[++i]);
    else if (args[i] === "--est-usd") estUsd = Number(args[++i]);
    else if (args[i] === "--check" || args[i] === "check") doCheck = true;
    else if (args[i] === "--reserve") doReserve = true;
    else if (args[i] === "--record") doRecord = true;
    else if (args[i] === "--claim") claimId = args[++i];
    else if (args[i] === "--refresh") refreshId = args[++i];
    else if (args[i] === "--reservation-id") reservationId = args[++i];
    else if (args[i] === "--ticket") ticket = args[++i];
    else if (args[i] === "--cli") cli = args[++i];
    else if (args[i] === "--model") model = args[++i];
    else if (args[i] === "--role") role = args[++i];
    else if (args[i] === "--exit-code") exitCode = Number(args[++i]) || 0;
    else if (args[i] === "--tokens") tokens = Number(args[++i]) || 0;
    else if (args[i] === "--estimated") estimated = true;
    else if (args[i] === "--settle-cost") doSettleCost = true;
    else if (args[i] === "--actual-usd") {
      const raw = args[++i];
      actualUsd = raw != null && /^([0-9]+([.][0-9]+)?|[.][0-9]+)$/.test(raw) ? Number(raw) : null;
    }
  }
  if (doSettleCost) {
    const res = settleCost(ledgerPath, ticket, actualUsd);
    console.log(JSON.stringify(res));
    process.exit(res.ok ? 0 : 2);
  }
  if (doRecord) {
    const row = recordRun({ cli, model, role, ticket, tokens, estUsd, estimated, exitCode }, ledgerPath, reservationId);
    console.log(JSON.stringify({ ok: true, row }));
    process.exit(0);
  }
  if (refreshId) {
    const res = refreshReservations(ledgerPath, [refreshId]);
    console.log(JSON.stringify({ ok: res.missing.length === 0, ...res }));
    process.exit(res.missing.length === 0 ? 0 : 2);
  }
  if (claimId) {
    const claimed = claimForkReservation(ledgerPath, claimId, budgetOverride);
    console.log(JSON.stringify(claimed));
    process.exit(claimed.ok ? 0 : 2);
  }
  const res = doReserve
    ? reserveBudget(ledgerPath, { estUsd: estUsd > 0 ? estUsd : 0.05, budgetUsd: budgetOverride, ticket, cli, model })
    : checkBudget(ledgerPath, budgetOverride, estUsd);
  console.log(JSON.stringify(res));
  if ((doCheck || doReserve) && !res.ok) process.exit(2);
}

export function markLedgerRun(filePath, resume = false) {
  if (resume) return;
  const full = path.resolve(filePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  withLedgerLock(full, () => {
    reapExpiredReservationsLocked(full);
    fs.appendFileSync(full, JSON.stringify({ kind: "run-start", ts: new Date().toISOString() }) + "\n");
  });
}

export function spendForTicket(filePath, ticketId) {
  const id = String(ticketId || "");
  const rows = readLedger(filePath);
  let start = 0;
  let runStartMs = null;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i] && rows[i].kind === "run-start") start = i + 1;
    if (rows[i] && rows[i].kind === "run-start") runStartMs = Date.parse(rows[i].ts);
  }
  let sum = 0;
  for (const r of rows.slice(start)) {
    // Charges written late for a reservation made in an earlier run (reaped, released, settled)
    // belong to that earlier run's ticket spend. The global cap still counts them.
    const late = r.reaped || r.released || isSettlement(r);
    if (late && runStartMs != null && Number.isFinite(Number(r.reservedAtMs)) && Number(r.reservedAtMs) < runStartMs) continue;
    const t = String(r.ticket || "");
    const forkSuffix = t.startsWith(id + "-") ? t.slice(id.length + 1) : "";
    if (t === id || t === id + "-lead" || t === "replan-" + id || t.startsWith(id + "-review-") || forkSuffix.startsWith("fork-")) {
      sum += Number(r.estUsd || 0);
    }
  }
  return Math.round(sum * 1e6) / 1e6;
}

// Before a dispatch: stop when the ticket or the run has no budget left.
// Otherwise cap this call at the remaining ticket and run budget, so one
// in-flight call is the most either cap can be exceeded by.
export function budgetBeforeDispatch(filePath, { runBudgetUsd = null, ticketId, ticketBudgetUsd, requestedUsd, ignoreReservations = false, shareCount = 1 }) {
  const run = summarizeLedger(filePath, runBudgetUsd);
  if (run.status === "cost_unknown") {
    return { ok: false, which: "run", reason: "BUDGET STOP: " + unknownCostReason(run.unknownCostTickets), ticketSpent: null, run };
  }
  const runSpent = ignoreReservations ? run.committedUsd : run.totalUsd;
  const runRemaining = run.budgetUsd - runSpent;
  const ticketSpent = spendForTicket(filePath, ticketId);
  const ticketCap = Number(ticketBudgetUsd);
  const ticketRemaining = ticketBudgetUsd == null || !Number.isFinite(ticketCap) ? Infinity : ticketCap - ticketSpent;
  if (!(runRemaining > 0) || !(ticketRemaining > 0)) {
    const which = !(ticketRemaining > 0) ? "ticket" : "run";
    return {
      ok: false,
      which,
      reason: "BUDGET STOP: " + which + " budget exhausted (ticket " + ticketId + " spent $" + ticketSpent.toFixed(4) + " of $" + ticketCap + "; run $" + runSpent + " of $" + run.budgetUsd + ")",
      ticketSpent,
      run,
    };
  }
  const req = Number(requestedUsd);
  const shares = Number.isInteger(shareCount) && shareCount > 1 ? shareCount : 1;
  const budgetUsd = Math.min(Number.isFinite(req) && req > 0 ? req : ticketRemaining, ticketRemaining / shares, runRemaining / shares);
  return { ok: true, budgetUsd, ticketSpent, run };
}
