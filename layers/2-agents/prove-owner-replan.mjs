#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(SELF_DIR, "../..");
const RUN_SCRIPT = path.join(SELF_DIR, "noodle-run.mjs");
const QUESTIONS_BIN = path.join(REPO_DIR, "bin", "sf-questions");
const ESC_REVIEW = path.join(SELF_DIR, "calibration", "04-changed-route-caller", "fake-review.json");

function copyAgentsDir(destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of fs.readdirSync(SELF_DIR)) {
    if (name.endsWith(".mjs") || name.endsWith(".json")) {
      fs.copyFileSync(path.join(SELF_DIR, name), path.join(destDir, name));
    }
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-replan-"));
try {
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, "replanned-marker.ok"), "ok\n");
  const passReview = path.join(tmp, "pass-review.json");
  fs.writeFileSync(passReview, JSON.stringify({ findings: [] }));
  const ledger = path.join(tmp, "ledger.jsonl");

  // 1. Positive end-to-end case: SCOPE_ESCALATION -> sf-questions answer -> --resume replans & runs
  const qDir = path.join(tmp, "queue");
  const outDir = path.join(tmp, "out");
  fs.mkdirSync(qDir, { recursive: true });
  fs.writeFileSync(path.join(qDir, "001-esc.json"), JSON.stringify({
    id: "001-esc",
    outcome: "Update server consent route only",
    constraints: ["server only"],
    files: ["server/consent.js"],
    verify: ["true"],
    budgetUsd: 1,
  }));
  fs.writeFileSync(path.join(qDir, "002-dep.json"), JSON.stringify({
    id: "002-dep",
    outcome: "Follow-up ticket",
    constraints: ["depends on 001-esc"],
    dependsOn: ["001-esc"],
    verify: ["true"],
    budgetUsd: 1,
  }));

  const escRun = spawnSync("node", [
    RUN_SCRIPT, "--mode", "check", "--repo", repo, "--queue", qDir, "--out", outDir,
    "--ledger", ledger, "--budget-usd", "10", "--review-file", ESC_REVIEW,
  ], { encoding: "utf8" });
  assert.equal(escRun.status, 1, "initial SCOPE_ESCALATION run must exit 1");
  const qBefore = JSON.parse(spawnSync("node", [QUESTIONS_BIN, "--out", outDir, "--json"], { encoding: "utf8" }).stdout);
  assert.ok(qBefore.items.some((it) => it.ticketId === "001-esc"), "001-esc must be pending before answer");

  const ansRun = spawnSync("node", [
    QUESTIONS_BIN, "answer", "--out", outDir, "--ticket", "001-esc",
    "--text", "Include web client changes in 001-esc",
  ], { encoding: "utf8" });
  assert.equal(ansRun.status, 0, "sf-questions answer must exit 0: " + ansRun.stderr);
  assert.ok(fs.existsSync(path.join(outDir, "owner-answers.json")), "owner-answers.json must be written");
  const qAfter = JSON.parse(spawnSync("node", [QUESTIONS_BIN, "--out", outDir, "--json"], { encoding: "utf8" }).stdout);
  assert.ok(!qAfter.items.some((it) => it.ticketId === "001-esc"), "answered 001-esc must not be listed as pending parked-notes");

  // 1b. If NOTES.md is written AFTER answeredAt (re-escalation), sf-questions MUST surface it again
  const notesFile = path.join(outDir, "parked", "001-esc", "NOTES.md");
  const futureSec = Math.floor(Date.now() / 1000) + 10;
  fs.utimesSync(notesFile, futureSec, futureSec);
  const qReEsc = JSON.parse(spawnSync("node", [QUESTIONS_BIN, "--out", outDir, "--json"], { encoding: "utf8" }).stdout);
  assert.ok(qReEsc.items.some((it) => it.ticketId === "001-esc"), "newer NOTES.md after answeredAt must resurface in sf-questions");

  const validReplan = path.join(tmp, "replan-valid.json");
  fs.writeFileSync(validReplan, JSON.stringify({
    id: "001-esc",
    outcome: "Update server consent route and web client",
    constraints: ["server and web client"],
    files: ["server/consent.js", "src/day.ts"],
    verify: ["true", "test -f replanned-marker.ok"],
    budgetUsd: 2,
  }));

  const resumeRun = spawnSync("node", [
    RUN_SCRIPT, "--mode", "check", "--resume", "--repo", repo, "--queue", qDir, "--out", outDir,
    "--ledger", ledger, "--budget-usd", "10", "--replan-file", validReplan, "--review-file", passReview,
  ], { encoding: "utf8" });
  assert.equal(resumeRun.status, 0, "resumed run with valid replan must exit 0: " + resumeRun.stdout + resumeRun.stderr);
  assert.match(resumeRun.stdout, /REPLAN APPLIED: 001-esc/);
  assert.match(resumeRun.stdout, /GATE \[PASS\] test -f replanned-marker\.ok/, "replanned ticket verify command must have executed");
  assert.ok(fs.existsSync(path.join(outDir, "replanned", "001-esc.json")), "replanned ticket file must be saved");
  assert.ok(!fs.existsSync(path.join(outDir, "parked", "001-esc")), "parked dir must be cleared after done");
  const qState = JSON.parse(fs.readFileSync(path.join(outDir, "queue-state.json"), "utf8"));
  assert.deepEqual(qState.completed, ["001-esc", "002-dep"]);
  assert.ok(typeof qState.appliedAnswers["001-esc"] === "string" && qState.appliedAnswers["001-esc"].length === 64, "answer hash must be recorded in queue-state.json");
  console.log("  PASS owner-answer-replan: SCOPE_ESCALATION -> sf-questions answer -> newer NOTES resurfaces -> --resume replanned & completed queue");

  // 2. Behavioral mutant: answer ignored on --resume
  const qFailDir = path.join(tmp, "queue-fail");
  fs.mkdirSync(qFailDir, { recursive: true });
  fs.writeFileSync(path.join(qFailDir, "001-esc.json"), JSON.stringify({
    id: "001-esc",
    outcome: "Update server consent route only",
    constraints: ["server only"],
    files: ["server/consent.js"],
    verify: ["true"],
    budgetUsd: 1,
  }));
  const mut1Dir = path.join(tmp, "mut-ignore");
  copyAgentsDir(mut1Dir);
  const origRunSrc = fs.readFileSync(RUN_SCRIPT, "utf8");
  const mut1Src = origRunSrc.replace("if (ownerAnswers.size > 0) {", "if (false && ownerAnswers.size > 0) {");
  assert.notEqual(mut1Src, origRunSrc, "mut1 replacement must apply");
  fs.writeFileSync(path.join(mut1Dir, "noodle-run.mjs"), mut1Src);
  const outMut1 = path.join(tmp, "out-mut1");
  fs.mkdirSync(outMut1, { recursive: true });
  spawnSync("node", [QUESTIONS_BIN, "answer", "--out", outMut1, "--ticket", "001-esc", "--text", "Include web client"], { encoding: "utf8" });
  const rMut1 = spawnSync("node", [
    path.join(mut1Dir, "noodle-run.mjs"), "--mode", "check", "--resume", "--repo", repo, "--queue", qFailDir, "--out", outMut1,
    "--ledger", ledger, "--budget-usd", "10", "--replan-file", validReplan, "--review-file", passReview,
  ], { encoding: "utf8" });
  assert.doesNotMatch(rMut1.stdout, /test -f replanned-marker\.ok/, "mutant ignoring answer must not run replanned verify");
  assert.ok(!fs.existsSync(path.join(outMut1, "replanned", "001-esc.json")), "mutant must not have produced replanned ticket");
  console.log("  CAUGHT mutant ignore-owner-answer-on-resume: replanned verify was skipped when answer was ignored");

  // 3. Invalid, verify-dropping, cycle-introducing, and over-budget re-plans are refused + behavioral mutant
  const badSchema = path.join(tmp, "replan-bad-schema.json");
  fs.writeFileSync(badSchema, JSON.stringify({ id: "001-esc", outcome: "Broken", constraints: ["x"], verify: [], budgetUsd: 1 }));
  const dropVerify = path.join(tmp, "replan-drop-verify.json");
  fs.writeFileSync(dropVerify, JSON.stringify({ id: "001-esc", outcome: "Weakened", constraints: ["x"], verify: ["test -f replanned-marker.ok"], budgetUsd: 1 }));
  const cycleReplan = path.join(tmp, "replan-cycle.json");
  fs.writeFileSync(cycleReplan, JSON.stringify({ id: "001-esc", outcome: "Cycle", constraints: ["x"], dependsOn: ["002-dep"], verify: ["true"], budgetUsd: 1 }));
  const changedFlag = path.join(tmp, "replan-changed-flag.json");
  fs.writeFileSync(changedFlag, JSON.stringify({ id: "001-esc", outcome: "Stories", constraints: ["x"], verify: ["true", "npx storybook tools test run --changed"], budgetUsd: 1 }));
  const overBudget = path.join(tmp, "replan-over-budget.json");
  fs.writeFileSync(overBudget, JSON.stringify({ id: "001-esc", outcome: "Too pricey", constraints: ["x"], verify: ["true"], budgetUsd: 25 }));

  for (const [label, file, pat] of [
    ["empty-verify", badSchema, /REPLAN REFUSED: 001-esc/],
    ["drop-original-verify", dropVerify, /REPLAN REFUSED: 001-esc.*dropped original verify/],
    ["cycle", cycleReplan, /REPLAN REFUSED: 001-esc.*dependency cycle/],
    ["git-diff-verify-flag", changedFlag, /REPLAN REFUSED: 001-esc.*git-diff flag/],
    ["over-budget", overBudget, /REPLAN REFUSED: 001-esc.*exceeds remaining cap/],
  ]) {
    const od = path.join(tmp, "out-" + label);
    spawnSync("node", [QUESTIONS_BIN, "answer", "--out", od, "--ticket", "001-esc", "--text", "Expand scope"], { encoding: "utf8" });
    const r = spawnSync("node", [
      RUN_SCRIPT, "--mode", "check", "--resume", "--repo", repo, "--queue", qDir, "--out", od,
      "--ledger", ledger, "--budget-usd", "10", "--replan-file", file, "--review-file", passReview,
    ], { encoding: "utf8" });
    assert.equal(r.status, 1, label + " replan must exit 1");
    assert.match(r.stderr, pat, label + " stderr mismatch: " + r.stderr);
    assert.ok(!fs.existsSync(path.join(od, "replanned", "001-esc.json")), label + " must not save replanned ticket");
  }

  const mut2Dir = path.join(tmp, "mut-accept-over");
  copyAgentsDir(mut2Dir);
  const origPlanSrc = fs.readFileSync(path.join(SELF_DIR, "plan.mjs"), "utf8");
  const mut2PlanSrc = origPlanSrc.replace(
    "return { ok: errors.length === 0, errors };",
    "return { ok: true, errors: [] };"
  );
  assert.notEqual(mut2PlanSrc, origPlanSrc, "mut2 replacement must apply");
  fs.writeFileSync(path.join(mut2Dir, "plan.mjs"), mut2PlanSrc);
  const outMut2 = path.join(tmp, "out-mut2");
  spawnSync("node", [QUESTIONS_BIN, "answer", "--out", outMut2, "--ticket", "001-esc", "--text", "Expand scope"], { encoding: "utf8" });
  const rMut2 = spawnSync("node", [
    path.join(mut2Dir, "noodle-run.mjs"), "--mode", "check", "--resume", "--repo", repo, "--queue", qDir, "--out", outMut2,
    "--ledger", ledger, "--budget-usd", "10", "--replan-file", overBudget, "--review-file", passReview,
  ], { encoding: "utf8" });
  assert.match(rMut2.stdout, /REPLAN APPLIED: 001-esc/, "mutant disabling validateReplannedTicket must accept over-budget replan");
  assert.ok(fs.existsSync(path.join(outMut2, "replanned", "001-esc.json")), "mutant must write over-budget replanned ticket");
  console.log("  CAUGHT mutant accept-invalid-or-overbudget-replan: real validator refused empty-verify, dropped-verify, cycle, --changed & $25>$10");

  // 4. Idempotent --resume: already-applied answer is NOT re-planned again + behavioral mutant
  const outIdem = path.join(tmp, "out-idem");
  const failOnceReplan = path.join(tmp, "replan-fail-verify.json");
  fs.writeFileSync(failOnceReplan, JSON.stringify({
    id: "001-esc",
    outcome: "Updated scope",
    constraints: ["server and web"],
    verify: ["true", "false"],
    budgetUsd: 2,
  }));
  spawnSync("node", [QUESTIONS_BIN, "answer", "--out", outIdem, "--ticket", "001-esc", "--text", "Include web client"], { encoding: "utf8" });
  const rIdem1 = spawnSync("node", [
    RUN_SCRIPT, "--mode", "check", "--resume", "--repo", repo, "--queue", qDir, "--out", outIdem,
    "--ledger", ledger, "--budget-usd", "10", "--replan-file", failOnceReplan, "--review-file", passReview,
  ], { encoding: "utf8" });
  assert.equal(rIdem1.status, 1, "first run saves replan then fails on verify: [true, false]");
  assert.match(rIdem1.stdout, /REPLAN APPLIED: 001-esc/);
  // Remove replan source file: a second --resume MUST reuse replanned/001-esc.json without reading --replan-file
  fs.rmSync(failOnceReplan);
  const rIdem2 = spawnSync("node", [
    RUN_SCRIPT, "--mode", "check", "--resume", "--repo", repo, "--queue", qDir, "--out", outIdem,
    "--ledger", ledger, "--budget-usd", "10", "--replan-file", failOnceReplan, "--review-file", passReview,
  ], { encoding: "utf8" });
  assert.match(rIdem2.stdout, /REPLAN SKIP: 001-esc answer already applied/);
  assert.doesNotMatch(rIdem2.stderr, /ENOENT/);

  const mut3Dir = path.join(tmp, "mut-replan-again");
  copyAgentsDir(mut3Dir);
  const mut3Src = origRunSrc.replace(
    "if (appliedAnswers[ticket.id] === answerHash && fs.existsSync(replanPath)) {",
    "if (false && appliedAnswers[ticket.id] === answerHash && fs.existsSync(replanPath)) {"
  );
  assert.notEqual(mut3Src, origRunSrc, "mut3 replacement must apply");
  fs.writeFileSync(path.join(mut3Dir, "noodle-run.mjs"), mut3Src);
  const rMut3 = spawnSync("node", [
    path.join(mut3Dir, "noodle-run.mjs"), "--mode", "check", "--resume", "--repo", repo, "--queue", qDir, "--out", outIdem,
    "--ledger", ledger, "--budget-usd", "10", "--replan-file", failOnceReplan, "--review-file", passReview,
  ], { encoding: "utf8" });
  assert.match(rMut3.stderr, /ENOENT/, "mutant skipping answer-hash check must attempt re-plan again and hit ENOENT");
  console.log("  CAUGHT mutant replan-already-applied-answer: second --resume reused saved replan without re-dispatching lead");
  // 5. A saved re-plan that no longer passes validation (written before the --changed rule) is NOT reused on --resume
  const outStale = path.join(tmp, "out-stale");
  const staleSrc = path.join(tmp, "replan-stale-src.json");
  fs.writeFileSync(staleSrc, JSON.stringify({ id: "001-esc", outcome: "Updated scope", constraints: ["server and web"], verify: ["true", "false"], budgetUsd: 2 }));
  spawnSync("node", [QUESTIONS_BIN, "answer", "--out", outStale, "--ticket", "001-esc", "--text", "Include web client"], { encoding: "utf8" });
  const rStale1 = spawnSync("node", [
    RUN_SCRIPT, "--mode", "check", "--resume", "--repo", repo, "--queue", qDir, "--out", outStale,
    "--ledger", ledger, "--budget-usd", "10", "--replan-file", staleSrc, "--review-file", passReview,
  ], { encoding: "utf8" });
  assert.match(rStale1.stdout, /REPLAN APPLIED: 001-esc/);
  const savedPath = path.join(outStale, "replanned", "001-esc.json");
  const savedStale = JSON.parse(fs.readFileSync(savedPath, "utf8"));
  savedStale.verify = ["true", "npx storybook tools test run --changed"];
  fs.writeFileSync(savedPath, JSON.stringify(savedStale, null, 2));
  const freshSrc = path.join(tmp, "replan-fresh-src.json");
  fs.writeFileSync(freshSrc, JSON.stringify({ id: "001-esc", outcome: "Updated scope", constraints: ["server and web"], verify: ["true", "test -f replanned-marker.ok"], budgetUsd: 2 }));
  const rStale2 = spawnSync("node", [
    RUN_SCRIPT, "--mode", "check", "--resume", "--repo", repo, "--queue", qDir, "--out", outStale,
    "--ledger", ledger, "--budget-usd", "10", "--replan-file", freshSrc, "--review-file", passReview,
  ], { encoding: "utf8" });
  assert.doesNotMatch(rStale2.stdout, /REPLAN SKIP: 001-esc/, "stale saved re-plan with --changed must not be reused: " + rStale2.stdout);
  assert.match(rStale2.stdout, /REPLAN APPLIED: 001-esc/, "stale saved re-plan must be re-planned: " + rStale2.stdout + rStale2.stderr);
  const afterStale = JSON.parse(fs.readFileSync(savedPath, "utf8"));
  assert.ok(!afterStale.verify.some((v) => /--changed/.test(v)), "re-planned ticket must not keep --changed");
  assert.equal(rStale2.status, 0, "re-planned ticket must run and pass: " + rStale2.stdout + rStale2.stderr);

  // Mutant: reuse the saved re-plan without validating it
  fs.writeFileSync(savedPath, JSON.stringify(savedStale, null, 2));
  const stState = JSON.parse(fs.readFileSync(path.join(outStale, "queue-state.json"), "utf8"));
  stState.completed = stState.completed.filter((id) => id !== "001-esc" && id !== "002-dep");
  fs.writeFileSync(path.join(outStale, "queue-state.json"), JSON.stringify(stState));
  const mut4Dir = path.join(tmp, "mut-reuse-unvalidated");
  copyAgentsDir(mut4Dir);
  const mut4Src = origRunSrc.replace(
    "const check = validateReplannedTicket(saved, ticket, { remainingUsd: curRemaining, forks: saved.forks || opts.forks, knownIds, queueTickets });",
    "const check = { ok: true, errors: [] };"
  );
  assert.notEqual(mut4Src, origRunSrc, "mut4 replacement must apply");
  fs.writeFileSync(path.join(mut4Dir, "noodle-run.mjs"), mut4Src);
  const rMut4 = spawnSync("node", [
    path.join(mut4Dir, "noodle-run.mjs"), "--mode", "check", "--resume", "--repo", repo, "--queue", qDir, "--out", outStale,
    "--ledger", ledger, "--budget-usd", "10", "--replan-file", freshSrc, "--review-file", passReview,
  ], { encoding: "utf8" });
  assert.match(rMut4.stdout, /REPLAN SKIP: 001-esc/, "mutant skipping reuse validation must reuse the stale --changed re-plan: " + rMut4.stdout + rMut4.stderr);
  console.log("  CAUGHT mutant reuse-unvalidated-replan: saved re-plan with --changed was re-validated, refused, and re-planned; mutant reused it");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
