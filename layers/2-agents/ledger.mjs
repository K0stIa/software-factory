#!/usr/bin/env node
// Budget ledger: tracks agent runs and estimated API-equivalent USD cost.
// Enforces a hard cap atomically before any new agent run starts (safe under concurrent workers).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_LEDGER = process.env.SF_LEDGER || "evidence/ledger.jsonl";
export const DEFAULT_BUDGET_USD = Number(process.env.SF_BUDGET_USD || "100");
export const DEFAULT_MAX_RUNS = Number(process.env.SF_MAX_RUNS || "200");

const MICRO = 1_000_000;
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_RESERVATION_TTL_MS = Number(process.env.SF_RESERVATION_TTL_MS || String(30 * 60 * 1000));
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function toMicro(usd) {
  return Math.round(Number(usd || 0) * MICRO);
}

function sleepMs(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function reservationsDir(filePath) {
  return path.resolve(filePath) + ".reservations";
}

function withLedgerLock(filePath, fn) {
  const full = path.resolve(filePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const lockPath = full + ".lock";
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }) + "\n");
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockPath, { force: true });
          continue;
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
    fs.rmSync(lockPath, { force: true });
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

export function readReservations(filePath = DEFAULT_LEDGER) {
  const dir = reservationsDir(filePath);
  if (!fs.existsSync(dir)) return [];
  const now = Date.now();
  const active = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const p = path.join(dir, name);
    try {
      const rec = JSON.parse(fs.readFileSync(p, "utf8"));
      if (now - Number(rec.tsMs || 0) > DEFAULT_RESERVATION_TTL_MS) {
        fs.rmSync(p, { force: true });
        continue;
      }
      active.push(rec);
    } catch {
      // ignore transient or corrupt reservation file
    }
  }
  return active;
}

export function summarizeLedger(filePath = DEFAULT_LEDGER, budgetUsdOverride = null) {
  const rows = readLedger(filePath).filter((r) => r.kind !== "run-start");
  const reservations = readReservations(filePath);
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
  const budgetUsd = budgetUsdOverride != null && Number.isFinite(Number(budgetUsdOverride))
    ? Number(budgetUsdOverride)
    : Number(process.env.SF_BUDGET_USD || DEFAULT_BUDGET_USD);
  const maxRuns = Number(process.env.SF_MAX_RUNS || DEFAULT_MAX_RUNS);
  const totalMicro = committedMicro + reservedMicro;
  return {
    runs: rows.length + reservations.length,
    committedRuns: rows.length,
    activeReservations: reservations.length,
    totalTokens,
    committedUsd: Math.round((committedMicro / MICRO) * 10000) / 10000,
    reservedUsd: Math.round((reservedMicro / MICRO) * 10000) / 10000,
    totalUsd: Math.round((totalMicro / MICRO) * 10000) / 10000,
    budgetUsd,
    maxRuns,
  };
}

export function checkBudget(filePath = DEFAULT_LEDGER, budgetUsdOverride = null, estUsd = 0) {
  const s = summarizeLedger(filePath, budgetUsdOverride);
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
    const check = checkBudget(filePath, budgetUsdOverride, estUsd);
    if (!check.ok) return { ok: false, reason: check.reason, summary: check.summary };
    const dir = reservationsDir(filePath);
    fs.mkdirSync(dir, { recursive: true });
    const id = Date.now() + "-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
    const rec = {
      id,
      tsMs: Date.now(),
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
        const rec = { id, tsMs: Date.now(), estUsd, cli: cli || "claude", model: model || "default", role: "worker", ticket, fork, forkRun: runId };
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

export function refreshReservations(filePath, ids) {
  return withLedgerLock(filePath, () => {
    const active = new Map(readReservations(filePath).map((r) => [r.id, r]));
    for (const id of ids) {
      const rec = active.get(id);
      if (!rec) continue;
      rec.tsMs = Date.now();
      const dir = reservationsDir(filePath);
      const tmp = path.join(dir, ".tmp-" + id);
      fs.writeFileSync(tmp, JSON.stringify(rec) + "\n");
      fs.renameSync(tmp, path.join(dir, id + ".json"));
    }
  });
}

export function claimForkReservation(filePath, id, budgetUsd = null) {
  const rec = readReservations(filePath).find((r) => r.id === id && r.fork);
  if (!rec) return { ok: false, reason: "fork reservation is missing or expired" };
  return { ok: true, id, estUsd: rec.estUsd, summary: summarizeLedger(filePath, budgetUsd) };
}

export function releaseReservation(filePath = DEFAULT_LEDGER, id = null) {
  if (!id) return;
  fs.rmSync(path.join(reservationsDir(filePath), id + ".json"), { force: true });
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
  };
  return withLedgerLock(full, () => {
    // A fork reservation carries its fork labels; copy them onto the recorded run.
    if (reservationId && !row.fork) {
      const held = readReservations(full).find((r) => r.id === reservationId && r.fork);
      if (held) { row.fork = held.fork; row.forkRun = held.forkRun; }
    }
    fs.appendFileSync(full, JSON.stringify(row) + "\n");
    if (reservationId) releaseReservation(full, reservationId);
    return row;
  });
}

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
  let reservationId = null;
  let ticket = null;
  let cli = "unknown";
  let model = "default";
  let role = "worker";
  let exitCode = 0;
  let tokens = 0;
  let estimated = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--ledger") ledgerPath = args[++i];
    else if (args[i] === "--budget-usd") budgetOverride = Number(args[++i]);
    else if (args[i] === "--est-usd") estUsd = Number(args[++i]);
    else if (args[i] === "--check" || args[i] === "check") doCheck = true;
    else if (args[i] === "--reserve") doReserve = true;
    else if (args[i] === "--record") doRecord = true;
    else if (args[i] === "--claim") claimId = args[++i];
    else if (args[i] === "--reservation-id") reservationId = args[++i];
    else if (args[i] === "--ticket") ticket = args[++i];
    else if (args[i] === "--cli") cli = args[++i];
    else if (args[i] === "--model") model = args[++i];
    else if (args[i] === "--role") role = args[++i];
    else if (args[i] === "--exit-code") exitCode = Number(args[++i]) || 0;
    else if (args[i] === "--tokens") tokens = Number(args[++i]) || 0;
    else if (args[i] === "--estimated") estimated = true;
  }
  if (doRecord) {
    const row = recordRun({ cli, model, role, ticket, tokens, estUsd, estimated, exitCode }, ledgerPath, reservationId);
    console.log(JSON.stringify({ ok: true, row }));
    process.exit(0);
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
  withLedgerLock(full, () => { fs.appendFileSync(full, JSON.stringify({ kind: "run-start", ts: new Date().toISOString() }) + "\n"); });
}

export function spendForTicket(filePath, ticketId) {
  const id = String(ticketId || "");
  const rows = readLedger(filePath);
  let start = 0;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i] && rows[i].kind === "run-start") start = i + 1;
  }
  let sum = 0;
  for (const r of rows.slice(start)) {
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
