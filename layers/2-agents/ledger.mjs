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

export function summarizeLedger(filePath = DEFAULT_LEDGER) {
  const rows = readLedger(filePath);
  let totalUsd = 0;
  let totalTokens = 0;
  for (const r of rows) {
    totalUsd += Number(r.estUsd || 0);
    totalTokens += Number(r.tokens || 0);
  }
  return {
    runs: rows.length,
    totalTokens,
    totalUsd: Math.round(totalUsd * 10000) / 10000,
    budgetUsd: DEFAULT_BUDGET_USD,
    maxRuns: DEFAULT_MAX_RUNS,
  };
}

export function checkBudget(filePath = DEFAULT_LEDGER) {
  const s = summarizeLedger(filePath);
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
  const row = {
    ts: new Date().toISOString(),
    cli: entry.cli || "unknown",
    model: entry.model || "default",
    role: entry.role || "adhoc",
    ticket: entry.ticket || null,
    tokens: Number(entry.tokens || 0),
    estUsd: entry.estUsd ?? estimateUsd(Number(entry.tokens || 0)),
    exitCode: Number(entry.exitCode ?? 0),
  };
  fs.appendFileSync(full, JSON.stringify(row) + "\n");
  return row;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2] || "status";
  if (cmd === "status") {
    console.log(JSON.stringify(summarizeLedger(), null, 2));
  } else if (cmd === "check") {
    const res = checkBudget();
    if (!res.ok) {
      console.error("BUDGET BLOCKED: " + res.reason);
      process.exit(2);
    }
    console.log(`BUDGET OK runs=${res.summary.runs}/${res.summary.maxRuns} estUsd=$${res.summary.totalUsd}/$${res.summary.budgetUsd}`);
  } else {
    console.error("Usage: ledger.mjs [status|check]");
    process.exit(1);
  }
}
