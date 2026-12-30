#!/usr/bin/env node
// Budget ledger: tracks agent runs and estimated API-equivalent USD cost.
// Enforces a hard cap before any new agent run starts.
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_LEDGER = process.env.SF_LEDGER || "evidence/ledger.jsonl";
export const DEFAULT_BUDGET_USD = Number(process.env.SF_BUDGET_USD || "100");
export const DEFAULT_MAX_RUNS = Number(process.env.SF_MAX_RUNS || "200");

export function readLedger(filePath = DEFAULT_LEDGER) {
  if (!fs.existsSync(filePath)) return [];
  const text = fs.readFileSync(filePath, "utf8").trim();
  if (!text) return [];
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

export function summarizeLedger(filePath = DEFAULT_LEDGER, budgetUsdOverride = null) {
  const rows = readLedger(filePath);
  let totalUsd = 0;
  let totalTokens = 0;
  for (const r of rows) {
    totalUsd += Number(r.estUsd || 0);
    totalTokens += Number(r.tokens || 0);
  }
  const budgetUsd = budgetUsdOverride != null && Number.isFinite(Number(budgetUsdOverride))
    ? Number(budgetUsdOverride)
    : Number(process.env.SF_BUDGET_USD || DEFAULT_BUDGET_USD);
  const maxRuns = Number(process.env.SF_MAX_RUNS || DEFAULT_MAX_RUNS);
  return {
    runs: rows.length,
    totalTokens,
    totalUsd: Math.round(totalUsd * 10000) / 10000,
    budgetUsd,
    maxRuns,
  };
}

export function checkBudget(filePath = DEFAULT_LEDGER, budgetUsdOverride = null) {
  const s = summarizeLedger(filePath, budgetUsdOverride);
  if (s.totalUsd >= s.budgetUsd) {
    return { ok: false, reason: `budget cap reached ($${s.totalUsd} >= $${s.budgetUsd})`, summary: s };
  }
  if (s.runs >= s.maxRuns) {
    return { ok: false, reason: `run-count cap reached (${s.runs} >= ${s.maxRuns})`, summary: s };
  }
  return { ok: true, summary: s };
}

export function estimateUsd(tokens) {
  // Conservative API-equivalent estimate: $0.015 per 1k tokens, $0.05 floor per run.
  if (tokens > 0) return Math.max(0.05, Math.round((tokens / 1000) * 0.015 * 10000) / 10000);
  return 0.05;
}

export function recordRun(entry, filePath = DEFAULT_LEDGER) {
  const full = path.resolve(filePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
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
  };
  fs.appendFileSync(full, JSON.stringify(row) + "\n");
  return row;
}

// CLI mode: node ledger.mjs [--ledger path] [--budget-usd num] [--check]
if (import.meta.url === "file://" + process.argv[1]) {
  const args = process.argv.slice(2);
  let ledgerPath = DEFAULT_LEDGER;
  let budgetOverride = null;
  let doCheck = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--ledger") ledgerPath = args[++i];
    else if (args[i] === "--budget-usd") budgetOverride = Number(args[++i]);
    else if (args[i] === "--check") doCheck = true;
  }
  const res = checkBudget(ledgerPath, budgetOverride);
  console.log(JSON.stringify(res));
  if (doCheck && !res.ok) process.exit(2);
}
