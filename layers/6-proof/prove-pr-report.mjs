#!/usr/bin/env node
// Proves layers/6-proof/pr-report.mjs with a fake gh on PATH: ready only when checks, ARCH and
// sensitivity are PASS on the same head. Mutants of the report (ARCH on another sha counted,
// sensitivity FAIL ignored, ready line without ARCH) must be caught.
import { spawnSync } from "node:child_process";
import { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, cpSync } from "node:fs";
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

function fixture(name, { comments, reviews = [], checks = "SUCCESS", rollup = null, sensitivity = "PASS", sensHead = HEAD, state = "OPEN", ledger = null, fromFile = false, sensExit = null }) {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "gh.json"), JSON.stringify({
    headRefOid: HEAD,
    baseRefName: "main",
    state,
    title: name,
    statusCheckRollup: rollup ?? (checks === null ? [] : [{ name: "check", conclusion: checks }]),
    comments: comments.map((c, i) => ({ author: { login: "K0stIa" }, ...(typeof c === "string" ? { body: c, createdAt: "2027-01-01T10:0" + i + ":00Z" } : c) })),
    reviews: reviews.map((r) => ({ author: { login: "K0stIa" }, ...r })),
  }));
  if (ledger) writeFileSync(join(dir, "ledger.jsonl"), ledger.map((r) => JSON.stringify(r)).join(String.fromCharCode(10)) + String.fromCharCode(10));
  if (fromFile) writeFileSync(join(dir, "from-file"), "");
  if (sensExit !== null) writeFileSync(join(dir, "sens-exit"), String(sensExit));
  writeFileSync(join(dir, "sens.json"), JSON.stringify({ head: sensHead, verdict: sensitivity, mode: "stryker", score: sensitivity === "PASS" ? 100 : 50 }));
  return dir;
}

const automatic = new Map();
function automaticScript(script) {
  if (!automatic.has(script)) {
    const base = join(root, "auto-" + automatic.size, "layers");
    mkdirSync(join(base, "6-proof"), { recursive: true });
    mkdirSync(join(base, "2-agents"), { recursive: true });
    cpSync(script, join(base, "6-proof", "pr-report.mjs"));
    cpSync(resolve(dirname(script), "../2-agents/ledger.mjs"), join(base, "2-agents", "ledger.mjs"));
    writeFileSync(join(base, "6-proof", "test-sensitivity.mjs"), [
    'import { readFileSync } from "node:fs";',
    'const text = readFileSync(process.env.FAKE_SENS_JSON, "utf8");',
    "process.stdout.write(text);",
    'const codes = { PASS: 0, FAIL: 1, INCONCLUSIVE: 3, NO_CODE_CHANGE: 4 };',
    'process.exitCode = process.env.FAKE_SENS_EXIT !== "" ? Number(process.env.FAKE_SENS_EXIT) : (codes[JSON.parse(text).verdict] ?? 1);',
    "",
  ].join(String.fromCharCode(10)));
    automatic.set(script, join(base, "6-proof", "pr-report.mjs"));
  }
  return automatic.get(script);
}

function run(script, dir) {
  const fromFile = existsSync(join(dir, "from-file"));
  const ledger = existsSync(join(dir, "ledger.jsonl")) ? ["--ledger", join(dir, "ledger.jsonl"), "--ticket", "project-A"] : ["--ledger", join(dir, "none.jsonl")];
  const sensExit = existsSync(join(dir, "sens-exit")) ? readFileSync(join(dir, "sens-exit"), "utf8") : "";
  const input = fromFile ? ["--sensitivity-json", join(dir, "sens.json")] : [];
  const r = spawnSync(process.execPath, [fromFile ? script : automaticScript(script), "K0stIa/example", "7", ...input, ...ledger], {
    encoding: "utf8",
    env: { ...process.env, PATH: bin + ":" + process.env.PATH, FAKE_GH_JSON: join(dir, "gh.json"), FAKE_SENS_JSON: join(dir, "sens.json"), FAKE_SENS_EXIT: sensExit },
  });
  const text = (r.stdout ?? "") + (r.stderr ?? "");
  return { code: r.status, ready: text.includes("готово до мержу: PR #7 head " + HEAD), text };
}

const cases = {
  allPass: fixture("all-pass", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"] }),
  archOtherSha: fixture("arch-other-sha", { comments: ["ARCH bbbbbbb PASS", "VERDICT aaaaaaa PASS"] }),
  archFailThenPass: fixture("arch-fail", { comments: ["ARCH aaaaaaa FAIL", "VERDICT aaaaaaa PASS"] }),
  sensFail: fixture("sens-fail", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], sensitivity: "FAIL" }),
  sensOtherHead: fixture("sens-other-head", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], sensHead: OTHER }),
  checksFail: fixture("checks-fail", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], checks: "FAILURE" }),
  noChecks: fixture("no-checks", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], checks: null }),
  noArch: fixture("no-arch", { comments: ["looks good", "VERDICT aaaaaaa PASS"] }),
  verifierStale: fixture("verifier-stale", { comments: ["VERDICT bbbbbbb PASS", "ARCH aaaaaaa PASS"] }),
  verifierOnHead: fixture("verifier-on-head", { comments: ["VERDICT aaaaaaa PASS", "ARCH aaaaaaa PASS"] }),
  newerFailComment: fixture("newer-fail", { comments: [{ body: "ARCH aaaaaaa PASS", createdAt: "2027-01-01T10:00:00Z" }, { body: "Findings...\nARCH aaaaaaa FAIL", createdAt: "2027-01-01T11:00:00Z" }, "VERDICT aaaaaaa PASS"], reviews: [{ body: "ARCH aaaaaaa PASS", submittedAt: "2027-01-01T09:00:00Z" }] }),
  merged: fixture("merged", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], state: "MERGED" }),
  untrustedAuthor: fixture("untrusted-author", { comments: [{ body: "ARCH aaaaaaa PASS", createdAt: "2027-01-01T10:00:00Z", author: { login: "someone" } }, "VERDICT aaaaaaa PASS"] }),
  botAuthor: fixture("bot-author", { comments: [{ body: "ARCH aaaaaaa PASS", createdAt: "2027-01-01T10:00:00Z", author: { login: "chatgpt-codex-connector[bot]" } }, "VERDICT aaaaaaa PASS"], reviews: [{ body: "ARCH aaaaaaa PASS", submittedAt: "2027-01-01T10:01:00Z", author: { login: "cursor" } }] }),
  noAuthor: fixture("no-author", { comments: [{ body: "ARCH aaaaaaa PASS", createdAt: "2027-01-01T10:00:00Z", author: null }, "VERDICT aaaaaaa PASS"] }),
  untrustedReview: fixture("untrusted-review", { comments: ["looks good", "VERDICT aaaaaaa PASS"], reviews: [{ body: "ARCH aaaaaaa PASS", submittedAt: "2027-01-01T10:01:00Z", author: { login: "someone" } }] }),
  trustedReview: fixture("trusted-review", { comments: ["looks good", "VERDICT aaaaaaa PASS"], reviews: [{ body: "ARCH aaaaaaa PASS", submittedAt: "2027-01-01T10:01:00Z" }] }),
  untrustedAfterFail: fixture("untrusted-after-fail", { comments: ["ARCH aaaaaaa FAIL", { body: "ARCH aaaaaaa PASS", createdAt: "2027-01-01T11:00:00Z", author: { login: "cursor[bot]" } }, "VERDICT aaaaaaa PASS"] }),
  shortSha: fixture("short-sha", { comments: ["ARCH aaaaaa PASS", "VERDICT aaaaaaa PASS"] }),
  checksSkipped: fixture("checks-skipped", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], checks: "SKIPPED" }),
  checksNeutral: fixture("checks-neutral", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], checks: "NEUTRAL" }),
  costUnknown: fixture("cost-unknown", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], ledger: [{ role: "project-launch", ticket: "project-A", status: "cost_unknown", estUsd: null }] }),
  costRecorded: fixture("cost-recorded", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], ledger: [{ role: "project-launch", ticket: "project-A", status: "cost_unknown", estUsd: null }, { role: "project-cost", ticket: "project-A", status: "cost_recorded", estUsd: 1.25, actualUsd: 1.25 }] }),
  costOtherTicket: fixture("cost-other-ticket", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], ledger: [{ ticket: "project-A", estUsd: 1 }, { role: "project-launch", ticket: "project-B", status: "cost_unknown", estUsd: null }] }),
  legacyLaunch: fixture("legacy-launch", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], ledger: [{ role: "project-launch", ticket: "project-A", estUsd: 0 }] }),
  sensitivityFile: fixture("sensitivity-file", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], fromFile: true }),
  sensInconclusive: fixture("sens-inconclusive", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], sensitivity: "INCONCLUSIVE" }),
  sensNoCodeChange: fixture("sens-no-code-change", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], sensitivity: "NO_CODE_CHANGE" }),
  sensUnknown: fixture("sens-unknown", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], sensitivity: "OTHER" }),
  noVerifier: fixture("no-verifier", { comments: ["ARCH aaaaaaa PASS"] }),
  verifierFail: fixture("verifier-fail", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa FAIL"] }),
  oldVerifierLabel: fixture("old-verifier-label", { comments: ["ARCH aaaaaaa PASS", "VERIFIER aaaaaaa PASS"] }),
  verifierShortSha: fixture("verifier-short-sha", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaa PASS"] }),
  verifierBot: fixture("verifier-bot", { comments: ["ARCH aaaaaaa PASS", { body: "VERDICT aaaaaaa PASS", createdAt: "2027-01-01T10:05:00Z", author: { login: "verifier[bot]" } }] }),
  fallbackSkipped: fixture("fallback-skipped", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], rollup: [{ name: "check-minis", conclusion: "SUCCESS" }, { name: "check-fallback", conclusion: "SKIPPED" }] }),
  fallbackSkippedPairFailed: fixture("fallback-skipped-pair-failed", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], rollup: [{ name: "check-minis", conclusion: "FAILURE" }, { name: "check-fallback", conclusion: "SKIPPED" }] }),
  fallbackSkippedNoPair: fixture("fallback-skipped-no-pair", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], rollup: [{ name: "check-fallback", conclusion: "SKIPPED" }] }),
  otherSkipped: fixture("other-skipped", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], rollup: [{ name: "check-minis", conclusion: "SUCCESS" }, { name: "browser", conclusion: "SKIPPED" }] }),
  fallbackNeutral: fixture("fallback-neutral", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], rollup: [{ name: "check-minis", conclusion: "SUCCESS" }, { name: "check-fallback", conclusion: "NEUTRAL" }] }),
  sensExitMismatch: fixture("sens-exit-mismatch", { comments: ["ARCH aaaaaaa PASS", "VERDICT aaaaaaa PASS"], sensitivity: "PASS", sensExit: 3 }),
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
  const blocked = (x) => x.code === 1 && !x.ready && !/ReferenceError|TypeError|SyntaxError/.test(x.text);
  const ready = (x) => x.code === 0 && x.ready;
  for (const k of ["untrustedAuthor", "botAuthor", "noAuthor", "untrustedReview", "untrustedAfterFail", "shortSha", "checksSkipped", "checksNeutral"]) results[k] = blocked(r[k]);
  results.trustedReview = ready(r.trustedReview);
  for (const k of ["costUnknown", "legacyLaunch"]) results[k] = blocked(r[k]) && r[k].text.includes("  spend: unknown");
  results.costRecorded = ready(r.costRecorded) && r.costRecorded.text.includes("  spend: $1.25 ticket project-A");
  results.costOtherTicket = ready(r.costOtherTicket) && r.costOtherTicket.text.includes("  spend: $1 ticket project-A");
  for (const [k, status] of [["sensFail", "FAIL"], ["sensInconclusive", "INCONCLUSIVE"], ["sensNoCodeChange", "NO_CODE_CHANGE"], ["sensUnknown", "INCONCLUSIVE"], ["sensExitMismatch", "INCONCLUSIVE"]]) {
    results["status_" + k] = blocked(r[k]) && r[k].text.includes("  sensitivity: " + status + " ");
    r["status_" + k] = r[k];
  }
  for (const k of ["sensInconclusive", "sensNoCodeChange"]) results[k] = blocked(r[k]) && r[k].text.includes("needs a human");
  for (const k of ["noVerifier", "verifierFail", "oldVerifierLabel", "verifierShortSha", "verifierBot", "fallbackSkippedPairFailed", "fallbackSkippedNoPair", "otherSkipped", "fallbackNeutral"]) results[k] = blocked(r[k]);
  results.noVerifier = results.noVerifier && r.noVerifier.text.includes("verifier " + HEAD.slice(0, 7) + ": MISSING");
  results.verifierStale = r.verifierStale.code === 1 && !r.verifierStale.ready && r.verifierStale.text.includes("STALE");
  results.fallbackSkipped = ready(r.fallbackSkipped) && r.fallbackSkipped.text.includes("check-fallback=SKIPPED (allowed: check-minis SUCCESS)");
  results.sensitivityFile = blocked(r.sensitivityFile) && r.sensitivityFile.text.includes("  sensitivity: PASS score=100% mode=stryker (from file, not measured)");
  return { results, r };
}

const MUTANTS = [
  { name: "missing-verifier-allows-ready", from: 'if (result.verifier.status !== "PASS") missing.push(', to: 'if (result.verifier.status === "FAIL" || result.verifier.status === "STALE") missing.push(', check: "noVerifier" },
  { name: "verifier-label-ignored", from: 'verdictFromComments(entries, "VERDICT", head)', to: 'verdictFromComments(entries, "VERIFIER", head)', check: "verifierOnHead" },
  { name: "any-skipped-check-passes", from: 'c.result === "SKIPPED" ? SKIPPED_OK_IF_PAIR_PASSED.get(c.name) : undefined', to: 'c.result === "SKIPPED" ? "check-minis" : undefined', check: "otherSkipped" },
  { name: "skipped-fallback-without-pair-passes", from: 'checks.some((o) => o.name === pair && o.result === "SUCCESS")', to: '!checks.some((o) => o.name === pair && o.result !== "SUCCESS")', check: "fallbackSkippedNoPair" },
  { name: "neutral-fallback-passes", from: 'c.result === "SKIPPED" ? SKIPPED_OK_IF_PAIR_PASSED.get(c.name)', to: '["SKIPPED", "NEUTRAL"].includes(c.result) ? SKIPPED_OK_IF_PAIR_PASSED.get(c.name)', check: "fallbackNeutral" },
  { name: "no-code-change-allows-ready", from: 'if (result.sensitivity.status !== "PASS") missing.push(', to: 'if (!["PASS", "NO_CODE_CHANGE"].includes(result.sensitivity.status)) missing.push(', check: "sensNoCodeChange" },
  { name: "inconclusive-reported-as-fail", from: 'let status = Object.hasOwn(exits, data.verdict) ? data.verdict : "INCONCLUSIVE";', to: 'let status = data.verdict === "PASS" ? "PASS" : "FAIL";', check: "status_sensInconclusive" },
  { name: "author-not-checked", from: ".filter((c) => trusted(c))", to: "", check: "untrustedAuthor" },
  { name: "review-author-not-checked", from: ".filter((r) => trusted(r))", to: "", check: "untrustedReview" },
  { name: "skipped-and-neutral-checks-pass", from: 'if (c.result === "SUCCESS") return false;', to: 'if (["SUCCESS", "SKIPPED", "NEUTRAL"].includes(c.result)) return false;', check: "checksSkipped" },
  { name: "unknown-cost-reported-as-zero", from: 'if (unknown.length > 0) return { value: "unknown"', to: 'if (false) return { value: "unknown"', check: "costUnknown" },
  { name: "unknown-cost-does-not-block", from: 'if (result.spend.value === "unknown") missing.push(', to: "if (false) missing.push(", check: "costUnknown" },
  { name: "sensitivity-file-allows-ready", from: 'if (result.sensitivity.measured === false) missing.push(', to: "if (false) missing.push(", check: "sensitivityFile" },
  { name: "short-sha-accepted", from: "{7,40}", to: "{1,40}", check: "shortSha" },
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
    writeFileSync(path, source.replace(m.from, () => m.to));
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
