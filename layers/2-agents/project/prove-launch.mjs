#!/usr/bin/env node
// Proves layers/2-agents/project/launch.mjs without network: fetch is replaced in every child process.
// Mutants of launch.mjs and of the ledger's unknown-cost handling must be caught.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const launch = resolve(here, "launch.mjs");
const ledgerModule = resolve(here, "../ledger.mjs");
const root = mkdtempSync(join(tmpdir(), "sf-prove-launch-"));
let failures = 0;
let counter = 0;

const spec = join(root, "SPEC.md");
writeFileSync(spec, "# SPEC\n\nStage A: do the thing.\n");

const mock = join(root, "mock-fetch.mjs");
writeFileSync(mock, [
  'import { appendFileSync } from "node:fs";',
  "globalThis.fetch = async (url) => {",
  '  appendFileSync(process.env.SF_TEST_FETCH_LOG, String(url) + String.fromCharCode(10));',
  '  return new Response(JSON.stringify({ project: { id: "bc-test" } }), { status: 200 });',
  "};",
  "",
].join("\n"));

const baseEnv = { ...process.env };
for (const name of ["PROJECT_API_KEY", "PROJECT_API_URL", "SF_BUDGET_USD", "SF_MAX_RUNS", "SF_LEDGER", "NODE_OPTIONS"]) delete baseEnv[name];

function run(script, extra, env = {}, setup = {}) {
  counter++;
  const dir = join(root, "run-" + counter);
  mkdirSync(dir);
  const ledger = setup.ledger ?? join(dir, "ledger.jsonl");
  if (setup.seed) writeFileSync(ledger, setup.seed.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const out = join(dir, "out");
  const fetchLog = join(dir, "fetch.log");
  const args = ["--import", pathToFileURL(mock).href, script, spec, "--repo", "K0stIa/medcheck-web", "--base", "sf/stage-a", "--scope", "A", "--out", out, "--ledger", ledger, ...extra];
  const r = spawnSync(process.execPath, args, {
    encoding: "utf8",
    timeout: 20000,
    env: { ...baseEnv, ...env, SF_TEST_FETCH_LOG: fetchLog },
  });
  const raw = existsSync(ledger) ? readFileSync(ledger, "utf8") : null;
  const rows = (raw ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const calls = existsSync(fetchLog) ? readFileSync(fetchLog, "utf8").split("\n").filter(Boolean) : [];
  return { code: r.status, out, ledger, raw, rows, calls, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function ledgerCli(script, ledger, args) {
  const module = resolve(dirname(script), "../ledger.mjs");
  const r = spawnSync(process.execPath, [module, "--ledger", ledger, ...args], { encoding: "utf8", timeout: 20000, env: baseEnv });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch {}
  return { code: r.status, json, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

const loadLedger = (script) => import(pathToFileURL(resolve(dirname(script), "../ledger.mjs")).href);

function briefOk(r) {
  const p = join(r.out, "brief.md");
  return existsSync(p) && readFileSync(p, "utf8").trim() !== "" && readFileSync(p, "utf8").includes("Stage A");
}

function expect(label, ok, detail) {
  console.log((ok ? "  OK   " : "  BAD  ") + label + (ok ? "" : "\n" + String(detail).replace(/^/gm, "    ")));
  if (!ok) failures++;
}

function result(ok, runs) {
  return {
    ok,
    r: {
      code: runs.map((r) => r.code).join(","),
      stdout: runs.map((r) => r.stdout).join("\n"),
      stderr: runs.map((r) => r.stderr).join("\n"),
    },
  };
}

const checks = {
  dryRun(script) {
    const r = run(script, ["--dry-run"]);
    const api = run(script, ["--dry-run", "--api"], { PROJECT_API_KEY: "test-key" });
    const seed = [{ cli: "test", ticket: "old", estUsd: 1 }];
    const existing = run(script, ["--dry-run"], {}, { seed });
    const seeded = seed.map((x) => JSON.stringify(x)).join("\n") + "\n";
    return result(
      r.code === 0 && briefOk(r) && existsSync(join(r.out, "CHECKLIST.md")) && existsSync(join(r.out, "launch.json"))
        && r.raw === null && api.code === 0 && api.raw === null && api.calls.length === 0
        && existing.code === 0 && existing.raw === seeded,
      [r, api, existing],
    );
  },
  mainRefused(script) {
    const prepared = join(root, "prepared-brief.md");
    writeFileSync(prepared, "Prepared brief for stage A.\n");
    const r = run(script, ["--dry-run", "--base", "main", "--brief", prepared]);
    const alias = run(script, ["--dry-run", "--base", "origin/main", "--brief", prepared]);
    return result(r.code === 2 && alias.code === 2 && !existsSync(join(r.out, "brief.md")), [r, alias]);
  },
  ledgerWritten(script) {
    const r = run(script, []);
    const row = r.rows.find((x) => x.role === "project-launch");
    return result(r.code === 0 && briefOk(r) && Boolean(row) && row.status === "cost_unknown" && row.estUsd === null && row.ticket === "project-A", [r]);
  },
  apiWithoutKey(script) {
    const r = run(script, ["--api"], { PROJECT_API_KEY: "" });
    const withKey = run(script, ["--api"], { PROJECT_API_KEY: "test-key" });
    const mocked = withKey.rows.find((x) => x.role === "project-launch");
    return result(
      r.code === 3 && r.calls.length === 0 && r.raw === null && !existsSync(r.out)
        && withKey.code === 0 && withKey.calls.length === 1 && mocked?.status === "cost_unknown",
      [r, withKey],
    );
  },
  budgetExceeded(script) {
    const seed = [{ cli: "test", ticket: "old", estUsd: 1000 }];
    const r = run(script, [], {}, { seed });
    const api = run(script, ["--api"], { PROJECT_API_KEY: "test-key" }, { seed });
    return result(
      r.code === 2 && api.code === 2 && r.rows.length === 1 && api.rows.length === 1
        && api.calls.length === 0 && !existsSync(r.out) && !existsSync(api.out),
      [r, api],
    );
  },
  async unknownCost(script) {
    const L = await loadLedger(script);
    const first = run(script, []);
    const ledger = first.ledger;
    const summary = L.summarizeLedger(ledger);
    const check = L.checkBudget(ledger);
    const reserve = L.reserveBudget(ledger, { ticket: "other", estUsd: 0.1 });
    const dispatch = L.budgetBeforeDispatch(ledger, { ticketId: "project-A", ticketBudgetUsd: 10, requestedUsd: 1 });
    L.markLedgerRun(ledger);
    const again = run(script, ["--scope", "B"], {}, { ledger });
    const invalid = ledgerCli(script, ledger, ["--settle-cost", "--ticket", "project-A"]);
    const wrong = ledgerCli(script, ledger, ["--settle-cost", "--ticket", "project-B", "--actual-usd", "1"]);
    const stillBlocked = !L.checkBudget(ledger).ok;
    const settled = ledgerCli(script, ledger, ["--settle-cost", "--ticket", "project-A", "--actual-usd", "1.25"]);
    const after = L.summarizeLedger(ledger);
    const duplicate = ledgerCli(script, ledger, ["--settle-cost", "--ticket", "project-A", "--actual-usd", "1.25"]);
    const open = L.checkBudget(ledger);
    return result(
      first.code === 0
        && summary.status === "cost_unknown" && summary.totalUsd === null && summary.committedUsd === null
        && !check.ok && !reserve.ok && !dispatch.ok
        && again.code === 2 && invalid.code === 2 && wrong.code === 2 && stillBlocked
        && settled.code === 0 && after.totalUsd === 1.25 && after.runs === 1 && after.status === undefined
        && duplicate.code === 2 && open.ok && L.summarizeLedger(ledger).totalUsd === 1.25,
      [first, again, invalid, wrong, settled, duplicate],
    );
  },
  async unknownPreventsForkClaim(script) {
    const L = await loadLedger(script);
    const dir = join(root, "fork-" + (++counter));
    mkdirSync(dir);
    const ledger = join(dir, "ledger.jsonl");
    const forks = L.reserveForks(ledger, { count: 1, estUsd: 0.1, ticket: "T" });
    const id = forks.forks?.[0]?.reservationId;
    const r = run(script, [], {}, { ledger });
    const blocked = L.claimForkReservation(ledger, id);
    L.settleCost(ledger, "project-A", 0.5);
    const claimed = L.claimForkReservation(ledger, id);
    return result(forks.ok && r.code === 0 && !blocked.ok && claimed.ok, [r]);
  },
};

const LABELS = {
  dryRun: "dry-run writes brief, checklist and launch.json and does not write the ledger or call the API",
  mainRefused: "base main and origin/main are refused with exit 2",
  ledgerWritten: "launch records a project-launch row with unknown cost",
  apiWithoutKey: "--api without PROJECT_API_KEY exits 3, makes no API call and records nothing",
  budgetExceeded: "exhausted budget refuses manual and API launches",
  unknownCost: "unknown cost blocks the budget until the actual cost is recorded",
  unknownPreventsForkClaim: "unknown cost blocks claiming a fork reservation",
};

const MUTANTS = [
  { name: "base-main-allowed", from: "if (isMainBase(values.base))", to: "if (false)", check: "mainRefused" },
  { name: "brief-not-generated", from: 'writeFileSync(briefPath, brief.text);', to: "void briefPath;", check: "dryRun" },
  { name: "brief-empty", from: 'writeFileSync(briefPath, brief.text);', to: 'writeFileSync(briefPath, "");', check: "dryRun" },
  { name: "launch-without-ledger-entry", from: 'recordRun({ cli: "project"', to: 'void ({ cli: "project"', check: "ledgerWritten" },
  { name: "api-without-key-calls-api", from: 'if (!key) return { ok: false, code: 3, message: "--api: PROJECT_API_KEY is not set; use the manual launch in LAUNCH.md" };', to: "", check: "apiWithoutKey" },
  { name: "budget-check-removed", from: 'if (!budget.ok) fail("ledger budget check failed: " + (budget.reason ?? "budget exhausted"));', to: "", check: "budgetExceeded" },
  { name: "dry-run-writes-ledger", from: "    if (!dryRun) {\n      recordRun(", to: "    if (true) {\n      recordRun(", check: "dryRun" },
  { name: "launch-records-cost-as-zero", from: 'role: "project-launch", ticket: "project-" + values.scope, status: "cost_unknown"', to: 'role: "project-launch", ticket: "project-" + values.scope, estUsd: 0', check: "unknownCost" },
  { name: "unknown-cost-summary-as-zero", ledger: true, from: "const unknown = unknownCostTickets(rows);", to: "const unknown = [];", check: "unknownCost" },
  { name: "unknown-cost-budget-as-zero", ledger: true, from: 'if (s.status === "cost_unknown") return { ok: false, reason: unknownCostReason(s.unknownCostTickets), summary: s };', to: 'if (s.status === "cost_unknown") return { ok: true, summary: s };', check: "unknownCost" },
  { name: "unknown-cost-dispatch-as-zero", ledger: true, from: 'if (run.status === "cost_unknown") {', to: "if (false) {", check: "unknownCost" },
  { name: "cost-recorded-counts-as-run", ledger: true, from: 'rows.filter((r) => !isSettlement(r) && r.status !== "cost_recorded").length', to: 'rows.filter((r) => !isSettlement(r)).length', check: "unknownCost" },
  { name: "unknown-cost-fork-claim-allowed", ledger: true, from: "if (unknown.length > 0) return { ok: false, reason: unknownCostReason(unknown) };", to: "", check: "unknownPreventsForkClaim" },
];

function copyLayout(name) {
  const dir = join(root, name, "project");
  mkdirSync(dir, { recursive: true });
  cpSync(ledgerModule, join(dir, "..", "ledger.mjs"));
  for (const f of ["brief.mjs", "policy.md", "launch.mjs"]) cpSync(resolve(here, f), join(dir, f));
  mkdirSync(join(dir, "..", "..", "..", "docs"), { recursive: true });
  cpSync(resolve(here, "../../../docs/LESSONS.md"), join(dir, "..", "..", "..", "docs", "LESSONS.md"));
  return dir;
}

try {
  console.log("== launch ==");
  for (const [name, label] of Object.entries(LABELS)) {
    const c = await checks[name](launch);
    expect(label, c.ok, "exit " + c.r.code + "\n" + c.r.stdout + c.r.stderr);
  }

  console.log("== control: unmutated copy in the mutant layout ==");
  const control = join(copyLayout("control"), "launch.mjs");
  for (const name of Object.keys(checks)) {
    const c = await checks[name](control);
    expect("control copy passes " + name, c.ok, "exit " + c.r.code + "\n" + c.r.stdout + c.r.stderr);
  }

  console.log("== mutants of launch.mjs and ledger.mjs ==");
  for (const m of MUTANTS) {
    const source = readFileSync(m.ledger ? ledgerModule : launch, "utf8");
    if (source.split(m.from).length !== 2) {
      expect("mutant " + m.name + " applied exactly once", false, "pattern count " + (source.split(m.from).length - 1));
      continue;
    }
    const dir = copyLayout("mutant-" + m.name);
    const target = m.ledger ? join(dir, "..", "ledger.mjs") : join(dir, "launch.mjs");
    writeFileSync(target, source.replace(m.from, () => m.to));
    const c = await checks[m.check](join(dir, "launch.mjs"));
    const crashed = /ERR_MODULE_NOT_FOUND|SyntaxError|ReferenceError|TypeError/.test(c.r.stderr);
    const caught = !c.ok && !crashed;
    console.log((caught ? "  CAUGHT   " : "  SURVIVED ") + m.name + (crashed ? " (crashed, not counted as caught)" : ""));
    if (crashed) console.log(c.r.stderr);
    if (!caught) failures++;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(failures === 0 ? "prove-launch: ALL PASS" : "prove-launch: FAIL (" + failures + ")");
process.exit(failures === 0 ? 0 : 1);
