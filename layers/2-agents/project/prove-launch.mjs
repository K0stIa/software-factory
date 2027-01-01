#!/usr/bin/env node
// Proves layers/2-agents/project/launch.mjs: a valid dry-run writes a non-empty brief and checklist,
// base main is refused, a real launch writes a ledger row, and mutants of launch.mjs
// (base=main allowed, brief not generated or empty, launch without a ledger entry) are caught.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, cpSync } from "node:fs";
import { spawnSync as spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const launch = resolve(here, "launch.mjs");
const ledgerModule = resolve(here, "../ledger.mjs");
const root = mkdtempSync(join(tmpdir(), "sf-prove-launch-"));
let failures = 0;
let counter = 0;

const spec = join(root, "SPEC.md");
writeFileSync(spec, "# SPEC\n\nStage A: do the thing.\n");

function run(script, extra, env = {}) {
  counter++;
  const dir = join(root, "run-" + counter);
  mkdirSync(dir);
  const ledger = join(dir, "ledger.jsonl");
  const out = join(dir, "out");
  const args = [script, spec, "--repo", "K0stIa/medcheck-web", "--base", "sf/stage-a", "--scope", "A", "--out", out, "--ledger", ledger, ...extra];
  const r = spawnSync(process.execPath, args, { encoding: "utf8", env: { ...process.env, ...env } });
  const rows = existsSync(ledger) ? readFileSync(ledger, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { code: r.status, out, rows, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function briefOk(r) {
  const p = join(r.out, "brief.md");
  return existsSync(p) && readFileSync(p, "utf8").trim() !== "" && readFileSync(p, "utf8").includes("Stage A");
}

function expect(label, ok, detail) {
  console.log((ok ? "  OK   " : "  BAD  ") + label + (ok ? "" : "\n" + String(detail).replace(/^/gm, "    ")));
  if (!ok) failures++;
}

const checks = {
  dryRun(script) {
    const r = run(script, ["--dry-run"]);
    return { ok: r.code === 0 && briefOk(r) && existsSync(join(r.out, "CHECKLIST.md")) && existsSync(join(r.out, "launch.json")), r };
  },
  mainRefused(script) {
    const prepared = join(root, "prepared-brief.md");
    writeFileSync(prepared, "Prepared brief for stage A.\n");
    const r = run(script, ["--dry-run", "--base", "main", "--brief", prepared]);
    const alias = run(script, ["--dry-run", "--base", "origin/main", "--brief", prepared]);
    return { ok: r.code === 2 && alias.code === 2 && !existsSync(join(r.out, "brief.md")), r };
  },
  ledgerWritten(script) {
    const r = run(script, []);
    const row = r.rows.find((x) => x.role === "project-launch");
    return { ok: r.code === 0 && briefOk(r) && Boolean(row) && row.estUsd === 0 && row.ticket === "project-A", r };
  },
  apiWithoutKey(script) {
    const r = run(script, ["--api"], { PROJECT_API_KEY: "" });
    return { ok: r.code === 3 && r.rows.length === 0, r };
  },
};

const MUTANTS = [
  { name: "base-main-allowed", from: "if (isMainBase(values.base))", to: "if (false)", check: "mainRefused" },
  { name: "brief-not-generated", from: 'writeFileSync(briefPath, brief.text);', to: "void briefPath;", check: "dryRun" },
  { name: "brief-empty", from: 'writeFileSync(briefPath, brief.text);', to: 'writeFileSync(briefPath, "");', check: "dryRun" },
  { name: "launch-without-ledger-entry", from: 'recordRun({ cli: "project"', to: 'void ({ cli: "project"', check: "ledgerWritten" },
];

try {
  console.log("== launch ==");
  for (const [name, label] of [["dryRun", "dry-run writes brief, checklist and launch.json"], ["mainRefused", "base main and origin/main are refused with exit 2"], ["ledgerWritten", "launch records a zero-cost project-launch row in the ledger"], ["apiWithoutKey", "--api without PROJECT_API_KEY exits 3 and records nothing"]]) {
    const c = checks[name](launch);
    expect(label, c.ok, "exit " + c.r.code + "\n" + c.r.stdout + c.r.stderr);
  }

  console.log("== control: unmutated copy in the mutant layout ==");
  const controlDir = join(root, "control", "project");
  mkdirSync(controlDir, { recursive: true });
  cpSync(ledgerModule, join(controlDir, "..", "ledger.mjs"));
  for (const f of ["brief.mjs", "policy.md"]) cpSync(resolve(here, f), join(controlDir, f));
  const control = join(controlDir, "launch.mjs");
  cpSync(launch, control);
  for (const name of ["dryRun", "mainRefused", "ledgerWritten", "apiWithoutKey"]) {
    const c = checks[name](control);
    expect("control copy passes " + name, c.ok, "exit " + c.r.code + "\n" + c.r.stdout + c.r.stderr);
  }

  console.log("== mutants of launch.mjs ==");
  const source = readFileSync(launch, "utf8");
  for (const m of MUTANTS) {
    if (source.split(m.from).length !== 2) {
      expect("mutant " + m.name + " applied exactly once", false, "pattern count " + (source.split(m.from).length - 1));
      continue;
    }
    const dir = join(root, "mutant-" + m.name, "project");
    mkdirSync(dir, { recursive: true });
    cpSync(ledgerModule, join(dir, "..", "ledger.mjs"));
    for (const f of ["brief.mjs", "policy.md"]) cpSync(resolve(here, f), join(dir, f));
    const path = join(dir, "launch.mjs");
    writeFileSync(path, source.replace(m.from, m.to));
    const c = checks[m.check](path);
    const crashed = /ERR_MODULE_NOT_FOUND|SyntaxError/.test(c.r.stderr);
    const caught = !c.ok && !crashed;
    console.log((caught ? "  CAUGHT   " : "  SURVIVED ") + m.name + (crashed ? " (crashed, not counted as caught)" : ""));
    if (!caught) failures++;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(failures === 0 ? "prove-launch: ALL PASS" : "prove-launch: FAIL (" + failures + ")");
process.exit(failures === 0 ? 0 : 1);
