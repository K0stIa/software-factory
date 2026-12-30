#!/usr/bin/env node
// Equivalence check linking layers/7-math/lean/Budget.lean to layers/2-agents/ledger.mjs.
// Lean itself evaluates `ledgerAllows` (via #eval on a temp copy of Budget.lean) for each
// boundary case; the result is compared with the real checkBudget() on a temp ledger.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkBudget, DEFAULT_BUDGET_USD, DEFAULT_MAX_RUNS, estimateUsd } from "../../2-agents/ledger.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const MICRO = 1_000_000; // Budget.lean models USD as integer micro-dollars.
const micro = (usd) => Math.round(usd * MICRO);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-lean-equiv-"));
try {
  const cases = [
    { name: "empty ledger", rows: [] },
    { name: "under both caps", rows: [{ estUsd: 0.05 }, { estUsd: 12.5 }] },
    { name: "just below usd cap", rows: [{ estUsd: DEFAULT_BUDGET_USD - 0.01 }] },
    { name: "exact usd cap", rows: [{ estUsd: DEFAULT_BUDGET_USD }] },
    { name: "above usd cap", rows: [{ estUsd: DEFAULT_BUDGET_USD + 0.05 }] },
    { name: "just below run cap", rows: Array.from({ length: DEFAULT_MAX_RUNS - 1 }, () => ({ estUsd: 0.01 })) },
    { name: "exact run cap", rows: Array.from({ length: DEFAULT_MAX_RUNS }, () => ({ estUsd: 0.01 })) },
  ];

  const ledgerResults = cases.map((tc) => {
    const file = path.join(tmpDir, tc.name.replace(/\s+/g, "-") + ".jsonl");
    fs.writeFileSync(file, tc.rows.map((r) => JSON.stringify(r)).join("\n") + (tc.rows.length ? "\n" : ""));
    const spent = micro(tc.rows.reduce((s, r) => s + r.estUsd, 0));
    return { actual: checkBudget(file).ok, spent, runs: tc.rows.length };
  });

  const evals = ledgerResults
    .map((r) => `#eval SoftwareFactory.Budget.ledgerAllows ${r.spent} ${micro(DEFAULT_BUDGET_USD)} ${r.runs} ${DEFAULT_MAX_RUNS}`)
    .join("\n");
  const leanFile = path.join(tmpDir, "BudgetEval.lean");
  fs.writeFileSync(leanFile, fs.readFileSync(path.join(here, "Budget.lean"), "utf8") + "\n" + evals + "\n");
  const out = execFileSync("lean", [leanFile], { encoding: "utf8" });
  const leanResults = out.split("\n").map((l) => l.trim()).filter((l) => l === "true" || l === "false").map((l) => l === "true");
  assert.equal(leanResults.length, cases.length, `expected ${cases.length} Lean #eval results, got ${leanResults.length}:\n${out}`);

  cases.forEach((tc, i) => {
    const { actual } = ledgerResults[i];
    console.log(`  ${tc.name.padEnd(20)} ledger.mjs=${actual}  Lean ledgerAllows=${leanResults[i]}`);
    assert.equal(actual, leanResults[i], `mismatch on "${tc.name}": ledger=${actual} lean=${leanResults[i]}`);
  });
  assert.ok(leanResults.includes(true) && leanResults.includes(false), "cases must cover both allow and block");

  // estimateUsd floor and positive monotonicity
  assert.equal(estimateUsd(0), 0.05);
  assert.equal(estimateUsd(100), 0.05);
  assert.equal(estimateUsd(10000), 0.15);
  assert.ok(estimateUsd(50000) > estimateUsd(10000));

  console.log(`PASS lean-equiv (${cases.length} boundary cases: Lean #eval of ledgerAllows == ledger.mjs checkBudget; estimateUsd floor ok)`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
