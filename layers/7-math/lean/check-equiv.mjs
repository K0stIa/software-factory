#!/usr/bin/env node
// Equivalence check linking layers/7-math/lean/Budget.lean to layers/2-agents/ledger.mjs.
// Lean itself evaluates ledgerAllows and canDispatch (via #eval on a temp copy of Budget.lean)
// for each boundary case; the result is compared with the real checkBudget() on a temp ledger.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkBudget, DEFAULT_BUDGET_USD, DEFAULT_MAX_RUNS, estimateUsd } from "../../2-agents/ledger.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const MICRO = 1_000_000;
const micro = (usd) => Math.round(usd * MICRO);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-lean-equiv-"));
try {
  const allowCases = [
    { name: "empty ledger", rows: [] },
    { name: "under both caps", rows: [{ estUsd: 0.05 }, { estUsd: 12.5 }] },
    { name: "just below usd cap", rows: [{ estUsd: DEFAULT_BUDGET_USD - 0.01 }] },
    { name: "exact usd cap", rows: [{ estUsd: DEFAULT_BUDGET_USD }] },
    { name: "above usd cap", rows: [{ estUsd: DEFAULT_BUDGET_USD + 0.05 }] },
    { name: "just below run cap", rows: Array.from({ length: DEFAULT_MAX_RUNS - 1 }, () => ({ estUsd: 0.01 })) },
    { name: "exact run cap", rows: Array.from({ length: DEFAULT_MAX_RUNS }, () => ({ estUsd: 0.01 })) },
  ];

  const dispatchCases = [
    { name: "dispatch fits exact cap", rows: [{ estUsd: 99.5 }], est: 0.5 },
    { name: "dispatch exceeds cap", rows: [{ estUsd: 99.6 }], est: 0.5 },
  ];

  const ledgerAllowResults = allowCases.map((tc) => {
    const file = path.join(tmpDir, tc.name.replace(/\s+/g, "-") + ".jsonl");
    fs.writeFileSync(file, tc.rows.map((r) => JSON.stringify(r)).join("\n") + (tc.rows.length ? "\n" : ""));
    const spent = micro(tc.rows.reduce((s, r) => s + r.estUsd, 0));
    return { actual: checkBudget(file).ok, spent, runs: tc.rows.length };
  });

  const ledgerDispatchResults = dispatchCases.map((tc) => {
    const file = path.join(tmpDir, tc.name.replace(/\s+/g, "-") + ".jsonl");
    fs.writeFileSync(file, tc.rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const spent = micro(tc.rows.reduce((s, r) => s + r.estUsd, 0));
    return { actual: checkBudget(file, null, tc.est).ok, spent, est: micro(tc.est), runs: tc.rows.length };
  });

  const evals = [
    ...ledgerAllowResults.map((r) => `#eval SoftwareFactory.Budget.ledgerAllows ${r.spent} ${micro(DEFAULT_BUDGET_USD)} ${r.runs} ${DEFAULT_MAX_RUNS}`),
    ...ledgerDispatchResults.map((r) => `#eval SoftwareFactory.Budget.canDispatch ${r.spent} ${r.est} ${micro(DEFAULT_BUDGET_USD)} ${r.runs} ${DEFAULT_MAX_RUNS}`),
  ].join("\n");

  const leanFile = path.join(tmpDir, "BudgetEval.lean");
  fs.writeFileSync(leanFile, fs.readFileSync(path.join(here, "Budget.lean"), "utf8") + "\n" + evals + "\n");
  const out = execFileSync("lean", [leanFile], { encoding: "utf8" });
  const leanResults = out.split("\n").map((l) => l.trim()).filter((l) => l === "true" || l === "false").map((l) => l === "true");
  const totalCases = allowCases.length + dispatchCases.length;
  assert.equal(leanResults.length, totalCases, `expected ${totalCases} Lean #eval results, got ${leanResults.length}:\n${out}`);

  allowCases.forEach((tc, i) => {
    const { actual } = ledgerAllowResults[i];
    console.log(`  ${tc.name.padEnd(24)} ledger.mjs=${actual}  Lean ledgerAllows=${leanResults[i]}`);
    assert.equal(actual, leanResults[i], `mismatch on "${tc.name}": ledger=${actual} lean=${leanResults[i]}`);
  });
  dispatchCases.forEach((tc, j) => {
    const idx = allowCases.length + j;
    const { actual } = ledgerDispatchResults[j];
    console.log(`  ${tc.name.padEnd(24)} ledger.mjs=${actual}  Lean canDispatch=${leanResults[idx]}`);
    assert.equal(actual, leanResults[idx], `mismatch on "${tc.name}": ledger=${actual} lean=${leanResults[idx]}`);
  });
  assert.ok(leanResults.includes(true) && leanResults.includes(false), "cases must cover both allow and block");

  assert.equal(estimateUsd(0), 0.05);
  assert.equal(estimateUsd(100), 0.05);
  assert.equal(estimateUsd(10000), 0.15);
  assert.ok(estimateUsd(50000) > estimateUsd(10000));

  console.log(`PASS lean-equiv (${totalCases} boundary cases: Lean #eval ledgerAllows + canDispatch == ledger.mjs checkBudget)`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
