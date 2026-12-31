#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_REVIEW_POLICY,
  loadReviewPolicy,
  parseReviewVerdict,
} from "./review.mjs";

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const CAL_DIR = path.join(SELF_DIR, "calibration");
const GATE_SCRIPT = path.join(SELF_DIR, "noodle-gate.mjs");

function loadCalibrationCases() {
  const names = fs.readdirSync(CAL_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  return names.map((name) => {
    const dir = path.join(CAL_DIR, name);
    return {
      name,
      dir,
      ticket: JSON.parse(fs.readFileSync(path.join(dir, "ticket.json"), "utf8")),
      diff: fs.readFileSync(path.join(dir, "diff.patch"), "utf8"),
      fakeReviewPath: path.join(dir, "fake-review.json"),
      fakeReviewRaw: fs.readFileSync(path.join(dir, "fake-review.json"), "utf8"),
      expected: JSON.parse(fs.readFileSync(path.join(dir, "expected.json"), "utf8")),
    };
  });
}

function runMutantCheck(mutPath, inputRaw, checkExpr) {
  const code = "import(" + JSON.stringify("file://" + mutPath) + ").then((m) => { const ev = m.parseReviewVerdict(" + JSON.stringify(inputRaw) + "); process.exit((" + checkExpr + ") ? 0 : 1); });";
  return spawnSync("node", ["-e", code], { encoding: "utf8" });
}

function runDeterministic() {
  const cases = loadCalibrationCases();
  assert.ok(cases.length >= 5, "expected at least 5 calibration cases");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-cal-"));
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo, { recursive: true });

  try {
    // 1. Run all 5 calibration cases through noodle-gate.mjs with fake-review.json
    for (const c of cases) {
      const outDir = path.join(tmp, "out-" + c.name);
      const r = spawnSync("node", [
        GATE_SCRIPT,
        "--repo", repo,
        "--worktree", repo,
        "--ticket", c.ticket.id,
        "--out", outDir,
        "--verify", "true",
        "--review-file", c.fakeReviewPath,
      ], { encoding: "utf8" });
      assert.equal(r.status, c.expected.exitCode, c.name + ": exit " + r.status + "\n" + r.stdout + "\n" + r.stderr);
      const findingsJson = JSON.parse(fs.readFileSync(path.join(outDir, c.ticket.id, "review-findings.json"), "utf8"));
      const resultJson = JSON.parse(fs.readFileSync(path.join(outDir, c.ticket.id, "result.json"), "utf8"));
      assert.equal(findingsJson.verdict, c.expected.verdict, c.name + ": verdict mismatch");
      assert.equal(resultJson.review.verdict, c.expected.verdict, c.name + ": result.json verdict mismatch");
      assert.deepEqual(
        findingsJson.blocking.map((b) => b.category),
        c.expected.blockingCategories,
        c.name + ": blocking categories mismatch",
      );
      assert.equal(findingsJson.advisories.length, c.expected.advisoriesCount, c.name + ": advisories count mismatch");
      assert.equal(findingsJson.escalations.length, c.expected.escalationsCount, c.name + ": escalations count mismatch");
      if (c.expected.advisoriesCount > 0) {
        assert.match(r.stdout, /ADVISORY \[blind-review\/default\]/, c.name + ": advisory missing from run output");
        assert.equal(resultJson.review.advisories.length, c.expected.advisoriesCount, c.name + ": advisories dropped from result.json");
      }
    }
    console.log("  PASS review calibration (" + cases.length + "/5 deterministic cases matched)");

    // 2. Owner policy override: .sf-review.json in repo root and explicit --review-policy
    const styleCase = cases.find((c) => c.name === "03-style-nit");
    const overrideRepo = path.join(tmp, "override-repo");
    fs.mkdirSync(overrideRepo, { recursive: true });
    fs.writeFileSync(path.join(overrideRepo, ".sf-review.json"), JSON.stringify({ blockCategories: { style: "low" } }));
    const rStrict = spawnSync("node", [
      GATE_SCRIPT,
      "--repo", overrideRepo,
      "--worktree", overrideRepo,
      "--ticket", styleCase.ticket.id,
      "--out", path.join(tmp, "out-strict"),
      "--verify", "true",
      "--review-file", styleCase.fakeReviewPath,
    ], { encoding: "utf8" });
    assert.equal(rStrict.status, 1, "repo .sf-review.json style=low must block style nit");
    const strictFindings = JSON.parse(fs.readFileSync(path.join(tmp, "out-strict", styleCase.ticket.id, "review-findings.json"), "utf8"));
    assert.equal(strictFindings.verdict, "FAIL");
    assert.equal(strictFindings.blocking.length, 1);

    const explicitPolicy = path.join(tmp, "explicit-policy.json");
    fs.writeFileSync(explicitPolicy, JSON.stringify({ blockCategories: { style: "never" }, scopeEscalation: "fail" }));
    const rOverride = spawnSync("node", [
      GATE_SCRIPT,
      "--repo", overrideRepo,
      "--worktree", overrideRepo,
      "--ticket", styleCase.ticket.id,
      "--out", path.join(tmp, "out-explicit"),
      "--verify", "true",
      "--review-file", styleCase.fakeReviewPath,
      "--review-policy", explicitPolicy,
    ], { encoding: "utf8" });
    assert.equal(rOverride.status, 0, "--review-policy style=never must override repo .sf-review.json");
    const escCase = cases.find((c) => c.name === "04-changed-route-caller");
    const escFail = parseReviewVerdict(escCase.fakeReviewRaw, loadReviewPolicy({ policyPath: explicitPolicy }));
    assert.equal(escFail.verdict, "FAIL", "scopeEscalation=fail policy must turn escalation into FAIL");
    console.log("  CAUGHT mutant policy-override: .sf-review.json blocks style, --review-policy overrides it");

    // 3. Strict fail-closed parsing on malformed/ambiguous outputs & invalid policy
    const badOutputs = [
      "",
      "PASS",
      "FAIL\n- legacy text",
      "Looks good to me!",
      "{}",
      '{"findings":"nope"}',
      '{"findings":[{"category":"made-up","severity":"low","file":"a.js","message":"x"}]}',
      '{"findings":[{"category":"style","severity":"extreme","file":"a.js","message":"x"}]}',
      '{"findings":[{"category":"style","severity":"low","file":"","message":"x"}]}',
      '{"findings":[{"category":"style","severity":"low","file":"a.js","message":""}]}',
    ];
    for (const bad of badOutputs) {
      const ev = parseReviewVerdict(bad, DEFAULT_REVIEW_POLICY);
      assert.equal(ev.verdict, "FAIL", "invalid output must fail closed: " + JSON.stringify(bad));
      assert.equal(ev.ok, false);
    }
    const fenced = parseReviewVerdict("```json\n" + JSON.stringify({ findings: [] }) + "\n```", DEFAULT_REVIEW_POLICY);
    assert.equal(fenced.verdict, "PASS", "single JSON fence must parse cleanly");
    const badPolicyPath = path.join(tmp, "bad-policy.json");
    fs.writeFileSync(badPolicyPath, JSON.stringify({ blockCategories: { bogus: "low" } }));
    assert.throws(() => loadReviewPolicy({ policyPath: badPolicyPath }), /unknown category/);
    console.log("  CAUGHT mutant fail-closed-review-parser: all 10 invalid/ambiguous outputs and bad policy rejected");
    const badLine = parseReviewVerdict('{"findings":[{"category":"style","severity":"low","file":"a.js","line":"abc","message":"x"}]}', DEFAULT_REVIEW_POLICY);
    assert.equal(badLine.verdict, "FAIL", "non-integer line must fail closed");
    const weakenRepo = path.join(tmp, "weaken-repo");
    fs.mkdirSync(weakenRepo, { recursive: true });
    fs.writeFileSync(path.join(weakenRepo, ".sf-review.json"), JSON.stringify({ blockCategories: { security: "high" } }));
    assert.throws(() => loadReviewPolicy({ repoRoot: weakenRepo }), /cannot weaken/);
    const neverBugPolicy = path.join(tmp, "never-bug.json");
    fs.writeFileSync(neverBugPolicy, JSON.stringify({ blockCategories: { correctness: "never" } }));
    assert.throws(() => loadReviewPolicy({ policyPath: neverBugPolicy }), /cannot be set to never/);
    console.log("  CAUGHT mutant repo-policy-weakening: .sf-review.json weakening and bug-never policy rejected");

    // 4. Behavioral code-mutation checks against temp copies of review.mjs
    const origReviewSrc = fs.readFileSync(path.join(SELF_DIR, "review.mjs"), "utf8");
    fs.copyFileSync(path.join(SELF_DIR, "review-policy.json"), path.join(tmp, "review-policy.json"));

    const mutA = path.join(tmp, "review-mut-a.mjs");
    fs.writeFileSync(mutA, origReviewSrc.replace(
      'if (threshold !== "never" && SEVERITY_RANK[f.severity] >= SEVERITY_RANK[threshold]) {',
      'if (false && threshold !== "never" && SEVERITY_RANK[f.severity] >= SEVERITY_RANK[threshold]) {',
    ));
    assert.notEqual(runMutantCheck(mutA, cases[0].fakeReviewRaw, 'ev.verdict === "FAIL"').status, 0, "threshold-bypass mutant must be caught");
    console.log("  CAUGHT mutant review-threshold-bypass: false-comment case failed when blocking check removed");

    const mutB = path.join(tmp, "review-mut-b.mjs");
    fs.writeFileSync(mutB, origReviewSrc.replace("advisories.push(f);", "/* dropped advisory */"));
    assert.notEqual(runMutantCheck(mutB, styleCase.fakeReviewRaw, 'ev.verdict === "PASS" && ev.advisories.length === 1').status, 0, "drop-advisories mutant must be caught");
    console.log("  CAUGHT mutant review-drop-advisories: style-nit case failed when advisories dropped");

    const mutC = path.join(tmp, "review-mut-c.mjs");
    fs.writeFileSync(mutC, origReviewSrc.replace(
      'return { ok: false, error: "ambiguous reviewer output (expected JSON {findings:[...]}): " + firstLine, findings: [] };',
      'return { ok: true, error: null, findings: [] };',
    ));
    assert.notEqual(runMutantCheck(mutC, "Looks good!", 'ev.verdict === "FAIL"').status, 0, "fail-open-parser mutant must be caught");
    console.log("  CAUGHT mutant review-fail-open-parser: ambiguous prose caught when fail-closed removed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

runDeterministic();
