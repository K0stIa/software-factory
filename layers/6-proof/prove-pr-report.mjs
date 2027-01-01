#!/usr/bin/env node
// Proves layers/6-proof/pr-report.mjs with a fake gh on PATH: ready only when checks, ARCH and
// sensitivity are PASS on the same head. Mutants of the report (ARCH on another sha counted,
// sensitivity FAIL ignored, ready line without ARCH) must be caught.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const reportScript = resolve(here, "pr-report.mjs");
const root = mkdtempSync(join(tmpdir(), "sf-prove-report-"));
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
let failures = 0;

const bin = join(root, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "gh"), '#!/bin/sh\ncat "$FAKE_GH_JSON"\n');
chmodSync(join(bin, "gh"), 0o755);

function fixture(name, { comments, reviews = [], checks = "SUCCESS", sensitivity = "PASS", sensHead = HEAD, state = "OPEN" }) {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "gh.json"), JSON.stringify({
    headRefOid: HEAD,
    baseRefName: "main",
    state,
    title: name,
    statusCheckRollup: checks === null ? [] : [{ name: "check", conclusion: checks }],
    comments: comments.map((c, i) => (typeof c === "string" ? { body: c, createdAt: "2027-01-01T10:0" + i + ":00Z" } : c)),
    reviews: reviews,
  }));
  writeFileSync(join(dir, "sens.json"), JSON.stringify({ head: sensHead, verdict: sensitivity, mode: "stryker", score: sensitivity === "PASS" ? 100 : 50 }));
  return dir;
}

function run(script, dir) {
  const r = spawnSync(process.execPath, [script, "K0stIa/example", "7", "--sensitivity-json", join(dir, "sens.json"), "--ledger", join(dir, "none.jsonl")], {
    encoding: "utf8",
    env: { ...process.env, PATH: bin + ":" + process.env.PATH, FAKE_GH_JSON: join(dir, "gh.json") },
  });
  const text = (r.stdout ?? "") + (r.stderr ?? "");
  return { code: r.status, ready: text.includes("готово до мержу: PR #7 head " + HEAD), text };
}

const cases = {
  allPass: fixture("all-pass", { comments: ["ARCH aaaaaaa PASS"] }),
  archOtherSha: fixture("arch-other-sha", { comments: ["ARCH bbbbbbb PASS"] }),
  archFailThenPass: fixture("arch-fail", { comments: ["ARCH aaaaaaa FAIL"] }),
  sensFail: fixture("sens-fail", { comments: ["ARCH aaaaaaa PASS"], sensitivity: "FAIL" }),
  sensOtherHead: fixture("sens-other-head", { comments: ["ARCH aaaaaaa PASS"], sensHead: OTHER }),
  checksFail: fixture("checks-fail", { comments: ["ARCH aaaaaaa PASS"], checks: "FAILURE" }),
  noChecks: fixture("no-checks", { comments: ["ARCH aaaaaaa PASS"], checks: null }),
  noArch: fixture("no-arch", { comments: ["looks good"] }),
  verifierStale: fixture("verifier-stale", { comments: ["VERIFIER bbbbbbb PASS", "ARCH aaaaaaa PASS"] }),
  verifierOnHead: fixture("verifier-on-head", { comments: ["VERIFIER aaaaaaa PASS", "ARCH aaaaaaa PASS"] }),
  newerFailComment: fixture("newer-fail", { comments: [{ body: "ARCH aaaaaaa PASS", createdAt: "2027-01-01T10:00:00Z" }, { body: "Findings...\nARCH aaaaaaa FAIL", createdAt: "2027-01-01T11:00:00Z" }], reviews: [{ body: "ARCH aaaaaaa PASS", submittedAt: "2027-01-01T09:00:00Z" }] }),
  merged: fixture("merged", { comments: ["ARCH aaaaaaa PASS"], state: "MERGED" }),
};

function expect(label, ok, detail) {
  console.log((ok ? "  OK   " : "  BAD  ") + label + (ok ? "" : "\n" + String(detail).replace(/^/gm, "    ")));
  if (!ok) failures++;
}

function suite(script) {
  const r = Object.fromEntries(Object.entries(cases).map(([k, dir]) => [k, run(script, dir)]));
  const results = {
    allPass: r.allPass.code === 0 && r.allPass.ready,
    archOtherSha: r.archOtherSha.code === 1 && !r.archOtherSha.ready,
    archFailThenPass: r.archFailThenPass.code === 1 && !r.archFailThenPass.ready,
    sensFail: r.sensFail.code === 1 && !r.sensFail.ready,
    sensOtherHead: r.sensOtherHead.code === 1 && !r.sensOtherHead.ready,
    checksFail: r.checksFail.code === 1 && !r.checksFail.ready,
    noChecks: r.noChecks.code === 1 && !r.noChecks.ready,
    noArch: r.noArch.code === 1 && !r.noArch.ready,
    verifierStale: r.verifierStale.code === 1 && !r.verifierStale.ready,
    verifierOnHead: r.verifierOnHead.code === 0 && r.verifierOnHead.ready,
    newerFailComment: r.newerFailComment.code === 1 && !r.newerFailComment.ready,
    merged: r.merged.code === 1 && !r.merged.ready,
  };
  return { results, r };
}

const MUTANTS = [
  { name: "arch-on-another-sha-counted", from: "const onHead = found.filter((v) => head.startsWith(v.sha));", to: "const onHead = found;", check: "archOtherSha" },
  { name: "sensitivity-fail-ignored", from: 'if (result.sensitivity.status !== "PASS") missing.push(', to: "if (false) missing.push(", check: "sensFail" },
  { name: "ready-without-arch", from: 'if (result.arch.status !== "PASS") missing.push(', to: "if (false) missing.push(", check: "noArch" },
];

try {
  console.log("== report ==");
  const base = suite(reportScript);
  for (const [k, ok] of Object.entries(base.results)) expect(k, ok, "exit " + base.r[k].code + "\n" + base.r[k].text);
  const bad = spawnSync(process.execPath, [reportScript, "bad"], { encoding: "utf8" });
  expect("bad arguments exit 2", bad.status === 2, "exit " + bad.status);

  console.log("== control: unmutated copy in the mutant layout ==");
  const layout = (name) => {
    const dir = join(root, name, "layers", "6-proof");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(root, name, "layers", "2-agents"), { recursive: true });
    cpSync(resolve(here, "../2-agents/ledger.mjs"), join(root, name, "layers", "2-agents", "ledger.mjs"));
    return join(dir, "pr-report.mjs");
  };
  const control = layout("control");
  cpSync(reportScript, control);
  const c = suite(control);
  expect("control copy behaves like the report", Object.values(c.results).every(Boolean), JSON.stringify(c.results));

  console.log("== mutants of pr-report.mjs ==");
  const source = readFileSync(reportScript, "utf8");
  for (const m of MUTANTS) {
    if (source.split(m.from).length !== 2) {
      expect("mutant " + m.name + " applied exactly once", false, "pattern count " + (source.split(m.from).length - 1));
      continue;
    }
    const path = layout("mutant-" + m.name);
    writeFileSync(path, source.replace(m.from, m.to));
    const s = suite(path);
    const crashed = s.r[m.check].code === null || /Error/.test(s.r[m.check].text) && s.r[m.check].code !== 0 && s.r[m.check].code !== 1;
    const caught = !s.results[m.check] && !crashed;
    console.log((caught ? "  CAUGHT   " : "  SURVIVED ") + m.name + (crashed ? " (crashed)" : ""));
    if (!caught) failures++;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(failures === 0 ? "prove-report: ALL PASS" : "prove-report: FAIL (" + failures + ")");
process.exit(failures === 0 ? 0 : 1);
