#!/usr/bin/env node
// Behavioral proof: a verify command that exits 0 but ran zero tests fails the gate.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { reportsZeroTests } from "./noodle-gate.mjs";

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const GATE = path.join(SELF_DIR, "noodle-gate.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-zero-"));

function gate(gateScript, repo, name, cmd) {
  const out = path.join(tmp, "out-" + name);
  const r = spawnSync("node", [gateScript, "--repo", repo, "--worktree", repo, "--ticket", "t-" + name, "--out", out, "--verify", cmd], { encoding: "utf8", timeout: 300000 });
  return { code: r.status, text: (r.stdout || "") + (r.stderr || "") };
}

try {
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");

  const storybookSkip = "echo 'No stories changed, so no tests ran.'; echo 'To test more, pass a ref (--changed main) or story files.'";
  const nodeSkip = "node --test";
  const realPass = "echo ' Test Files  6 passed (6)'; echo '      Tests  129 passed (129)'";

  assert.equal(reportsZeroTests("No stories changed, so no tests ran."), true);
  assert.equal(reportsZeroTests("\u2139 tests 0\n\u2139 pass 0"), true);
  assert.equal(reportsZeroTests("      Tests  129 passed (129)"), false);
  assert.equal(reportsZeroTests("Tests: 0 failed, 12 passed"), false);
  assert.equal(reportsZeroTests("\u001b[31m0 passing\u001b[0m"), true);
  assert.equal(reportsZeroTests("?   \tpkg\t[no test files]"), true);
  assert.equal(reportsZeroTests("running 0 tests"), true);
  assert.equal(reportsZeroTests("12 passing"), false);
  assert.equal(reportsZeroTests("?   \tx/cmd\t[no test files]\nok  \tx/core\t0.012s\n"), false);
  assert.equal(reportsZeroTests("running 12 tests\ntest result: ok. 12 passed; 0 failed\n\nDoc-tests app\nrunning 0 tests\n"), false);
  assert.equal(reportsZeroTests("?   \tx/cmd\t[no test files]\n"), true);
  assert.equal(reportsZeroTests("running 0 tests\n"), true);
  assert.equal(reportsZeroTests("Tests  129 passed (129)\nNo stories changed, so no tests ran.\n"), true);

  const r1 = gate(GATE, repo, "sb", storybookSkip);
  assert.notEqual(r1.code, 0, "storybook zero-test output must fail the gate: " + r1.text);
  assert.match(r1.text, /zero tests ran/);
  const r2 = gate(GATE, repo, "nt", nodeSkip);
  assert.notEqual(r2.code, 0, "node --test with zero tests must fail the gate: " + r2.text);
  const r3 = gate(GATE, repo, "ok", realPass);
  assert.equal(r3.code, 0, "a run with passing tests must still pass: " + r3.text);
  console.log("  PASS zero-tests fail-closed: storybook 'No stories changed' and node --test 'tests 0' fail the gate, 129 passed still passes");

  // Mutant: drop the zero-test check; the skipped storybook run passes the gate again.
  const mutDir = path.join(tmp, "mut");
  fs.mkdirSync(mutDir, { recursive: true });
  for (const name of fs.readdirSync(SELF_DIR)) {
    if (name.endsWith(".mjs") || name.endsWith(".json")) fs.copyFileSync(path.join(SELF_DIR, name), path.join(mutDir, name));
  }
  const src = fs.readFileSync(GATE, "utf8");
  const mut = src.replace("if (res.ok && reportsZeroTests(res.output)) {", "if (false) {");
  assert.notEqual(mut, src, "mutant replacement must apply");
  fs.writeFileSync(path.join(mutDir, "noodle-gate.mjs"), mut);
  const rm = gate(path.join(mutDir, "noodle-gate.mjs"), repo, "mut", storybookSkip);
  assert.equal(rm.code, 0, "mutant without the zero-test check must let the skipped run pass: " + rm.text);
  console.log("  CAUGHT mutant zero-tests-pass: without the check, 'No stories changed, so no tests ran.' exits 0 and the gate passes");

  const mixed = "?   \tx/cmd\t[no test files]\nok  \tx/core\t0.012s\n";
  const mutMixedDir = path.join(tmp, "mut-mixed");
  fs.mkdirSync(mutMixedDir, { recursive: true });
  for (const name of fs.readdirSync(SELF_DIR)) {
    if (name.endsWith(".mjs") || name.endsWith(".json")) fs.copyFileSync(path.join(SELF_DIR, name), path.join(mutMixedDir, name));
  }
  const mixedSrc = fs.readFileSync(path.join(mutMixedDir, "noodle-gate.mjs"), "utf8");
  const mixedMut = mixedSrc.replace("return !reportsPositiveTests(text);", "return true;");
  assert.notEqual(mixedMut, mixedSrc, "mixed mutant replacement must apply");
  fs.writeFileSync(path.join(mutMixedDir, "noodle-gate.mjs"), mixedMut);
  const mixedMod = await import(path.join(mutMixedDir, "noodle-gate.mjs"));
  assert.equal(mixedMod.reportsZeroTests(mixed), true, "mutant without the positive-test check must treat a mixed go run as zero tests");
  console.log("  CAUGHT mutant mixed-zero-tests: without the positive-test check, a passing go run that also prints [no test files] is treated as zero tests");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
