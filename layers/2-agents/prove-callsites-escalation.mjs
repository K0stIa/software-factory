#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { collectCallSites, extractChangedInterfaces } from "./callsites.mjs";
import { buildReviewPassPrompt } from "./review.mjs";

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(SELF_DIR, "../..");
const RUN_SCRIPT = path.join(SELF_DIR, "noodle-run.mjs");
const QUESTIONS_BIN = path.join(REPO_DIR, "bin", "sf-questions");
const ESC_REVIEW = path.join(SELF_DIR, "calibration", "04-changed-route-caller", "fake-review.json");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-cs-"));
try {
  // 1. Call-site collection on a real temp repo (changed route + exported symbol + message type)
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(path.join(repo, "server/routes"), { recursive: true });
  fs.mkdirSync(path.join(repo, "web/src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "server/routes/consent.js"), "export function saveConsent(app) { app.post('/api/v1/consent', () => {}); }\n");
  fs.writeFileSync(path.join(repo, "web/src/consentApi.js"), "export function sendConsent(accepted) { return fetch('/api/v1/consent', { method: 'POST', body: JSON.stringify({ accepted }) }); }\n");
  fs.writeFileSync(path.join(repo, "src/math.js"), "export function clampScore(n) { return Math.min(1000, n); }\n");
  fs.writeFileSync(path.join(repo, "web/src/scoreView.js"), "import { clampScore } from '../../src/math.js'; export const view = (x) => clampScore(x);\n");
  const diff = [
    "diff --git a/server/routes/consent.js b/server/routes/consent.js",
    "--- a/server/routes/consent.js",
    "+++ b/server/routes/consent.js",
    "@@ -1,1 +1,1 @@",
    "-export function saveConsent(app) { app.post('/api/v1/consent', () => {}); }",
    "+export function saveConsent(app) { app.post('/api/v1/consent', (req) => req.body.deletionCount); }",
    "diff --git a/src/math.js b/src/math.js",
    "--- a/src/math.js",
    "+++ b/src/math.js",
    "@@ -1,1 +1,1 @@",
    "-export function clampScore(n) { return Math.min(100, n); }",
    "+export function clampScore(n) { return Math.min(1000, n); }",
  ].join("\n");

  const iface = extractChangedInterfaces(diff);
  assert.ok(iface.routes.includes("/api/v1/consent"), "route must be extracted");
  assert.ok(iface.symbols.includes("clampScore"), "symbol must be extracted");
  const cs = collectCallSites(repo, diff);
  assert.ok(cs.text.includes("web/src/consentApi.js:1"), "unchanged route caller must be collected");
  assert.ok(cs.text.includes("web/src/scoreView.js:1"), "unchanged symbol caller must be collected");
  assert.ok(!cs.text.includes("server/routes/consent.js"), "changed file itself must be excluded from unchanged callers");
  const prompt = buildReviewPassPrompt("bugs-privacy", { id: "t1", outcome: "update", constraints: [], files: ["server/routes/consent.js"] }, diff, { callSites: cs.text });
  assert.ok(prompt.includes("Allowed files: server/routes/consent.js"), "prompt must include allowed files");
  assert.ok(prompt.includes("web/src/consentApi.js:1"), "prompt must include unchanged caller");
  console.log("  PASS callsites extraction: unchanged route & symbol callers collected and injected into review prompt");

  // 2. SCOPE_ESCALATION parks ticket with owner question (sf-questions), does NOT retry, and queues dependents as blocked
  const qDir = path.join(tmp, "queue");
  const outDir = path.join(tmp, "out");
  fs.mkdirSync(qDir, { recursive: true });
  fs.writeFileSync(path.join(qDir, "001-esc.json"), JSON.stringify({ id: "001-esc", outcome: "Update consent route", constraints: ["server only"], files: ["server/routes/consent.js"], verify: ["true"], budgetUsd: 0.5 }));
  fs.writeFileSync(path.join(qDir, "002-dep.json"), JSON.stringify({ id: "002-dep", outcome: "Followup", constraints: [], dependsOn: ["001-esc"], verify: ["true"], budgetUsd: 0.5 }));
  const qr = spawnSync("node", [
    RUN_SCRIPT,
    "--mode", "check",
    "--repo", repo,
    "--queue", qDir,
    "--out", outDir,
    "--retries", "2",
    "--review-file", ESC_REVIEW,
  ], { encoding: "utf8" });
  assert.equal(qr.status, 1, "SCOPE_ESCALATION queue must exit 1 (not silent pass)");
  assert.match(qr.stderr, /LEAD STATUS: SCOPE_ESCALATION ticket 001-esc/, "must log SCOPE_ESCALATION");
  assert.doesNotMatch(qr.stdout, /RETRY: attempt/, "SCOPE_ESCALATION must NOT retry");
  const res001 = JSON.parse(fs.readFileSync(path.join(outDir, "001-esc", "result.json"), "utf8"));
  assert.equal(res001.status, "scope_escalation");
  const qSummary = JSON.parse(fs.readFileSync(path.join(outDir, "queue-summary.json"), "utf8"));
  assert.deepEqual(qSummary.parked, ["001-esc"]);
  assert.deepEqual(qSummary.blocked, ["002-dep"]);
  assert.deepEqual(qSummary.done, []);
  const notes = fs.readFileSync(path.join(outDir, "parked/001-esc/NOTES.md"), "utf8");
  assert.match(notes, /Reason: scope_escalation/);
  const qOut = spawnSync("node", [QUESTIONS_BIN, "--out", outDir, "--json"], { encoding: "utf8" });
  assert.equal(qOut.status, 0);
  const qItems = JSON.parse(qOut.stdout).items;
  assert.ok(qItems.some((it) => it.text.includes("001-esc") && it.text.includes("scope_escalation")), "sf-questions must surface SCOPE_ESCALATION");
  console.log("  CAUGHT mutant scope-escalation-roundtrip: parked with reason=scope_escalation, zero retries, surfaced in sf-questions");
  // 2b. A parked escalation must NOT mask a real dependency cycle among unrelated tickets
  const cycQ = path.join(tmp, "queue-cycle");
  const cycOut = path.join(tmp, "out-cycle");
  fs.mkdirSync(cycQ, { recursive: true });
  fs.writeFileSync(path.join(cycQ, "001-esc.json"), JSON.stringify({ id: "001-esc", outcome: "Escalate", constraints: [], verify: ["true"], budgetUsd: 0.5 }));
  fs.writeFileSync(path.join(cycQ, "002-a.json"), JSON.stringify({ id: "002-a", outcome: "A", constraints: [], dependsOn: ["003-b"], verify: ["true"], budgetUsd: 0.5 }));
  fs.writeFileSync(path.join(cycQ, "003-b.json"), JSON.stringify({ id: "003-b", outcome: "B", constraints: [], dependsOn: ["002-a"], verify: ["true"], budgetUsd: 0.5 }));
  const cr = spawnSync("node", [RUN_SCRIPT, "--mode", "check", "--repo", repo, "--queue", cycQ, "--out", cycOut, "--review-file", ESC_REVIEW], { encoding: "utf8" });
  assert.notEqual(cr.status, 0);
  assert.match(cr.stderr, /Queue deadlock: 002-a, 003-b/, "unrelated cycle must still throw Queue deadlock");
  console.log("  CAUGHT mutant escalation-masks-deadlock: parked ticket did not hide unrelated 002-a/003-b cycle");
  // 2c. Shift-stop parking keeps the pre-existing exit code 0 (only escalation/failure makes the queue exit 1)
  const stQ = path.join(tmp, "queue-stop");
  fs.mkdirSync(stQ, { recursive: true });
  fs.writeFileSync(path.join(stQ, "001-a.json"), JSON.stringify({ id: "001-a", outcome: "A", constraints: [], verify: ["true"], budgetUsd: 0.5 }));
  const sr = spawnSync("node", [RUN_SCRIPT, "--mode", "check", "--repo", repo, "--queue", stQ, "--out", path.join(tmp, "out-stop"), "--max-minutes", "0"], { encoding: "utf8" });
  assert.equal(sr.status, 0, "shift-stop parking must keep exit 0: " + sr.stdout + sr.stderr);
  assert.match(sr.stdout, /SHIFT STOP: deadline reached, parked=001-a/);
  console.log("  CAUGHT mutant parked-changes-exit-code: shift-stop parking still exits 0, escalation exits 1");

  // 3. Behavioral code-mutation checks on callsites.mjs
  const origSrc = fs.readFileSync(path.join(SELF_DIR, "callsites.mjs"), "utf8");
  const mutRoute = path.join(tmp, "callsites-mut-route.mjs");
  fs.writeFileSync(mutRoute, origSrc.replace("if (routeMethod) routes.add(routeMethod[1]);", "").replace("if (apiPath) routes.add(apiPath[1]);", ""));
  const rMut1 = spawnSync("node", ["-e", "import(" + JSON.stringify("file://" + mutRoute) + ").then((m) => { const cs = m.collectCallSites(" + JSON.stringify(repo) + ", " + JSON.stringify(diff) + "); process.exit(cs.text.includes('consentApi.js') ? 0 : 1); });"], { encoding: "utf8" });
  assert.notEqual(rMut1.status, 0, "route-skip mutant must be caught");
  console.log("  CAUGHT mutant callsites-route-skip: unchanged route caller missed when route extraction removed");

  const mutSym = path.join(tmp, "callsites-mut-sym.mjs");
  fs.writeFileSync(mutSym, origSrc.replace("if (jsExport && !NOISE_SYMBOLS.has(jsExport[1])) symbols.add(jsExport[1]);", ""));
  const rMut2 = spawnSync("node", ["-e", "import(" + JSON.stringify("file://" + mutSym) + ").then((m) => { const cs = m.collectCallSites(" + JSON.stringify(repo) + ", " + JSON.stringify(diff) + "); process.exit(cs.text.includes('scoreView.js') ? 0 : 1); });"], { encoding: "utf8" });
  assert.notEqual(rMut2.status, 0, "symbol-skip mutant must be caught");
  console.log("  CAUGHT mutant callsites-symbol-skip: unchanged symbol caller missed when symbol extraction removed");

  // 4. Body-only edit: the export declaration stays on a context line, callers must still be collected
  const bodyRepo = path.join(tmp, "body-repo");
  fs.mkdirSync(bodyRepo, { recursive: true });
  fs.writeFileSync(path.join(bodyRepo, "api.js"), "export function formatGreeting(name) {\n  return \"Hello \" + String(name).trim();\n}\n");
  fs.writeFileSync(path.join(bodyRepo, "caller.js"), "import { formatGreeting } from \"./api.js\";\nexport function banner(user) {\n  return formatGreeting(user);\n}\n");
  const bodyDiff = ["diff --git a/api.js b/api.js", "--- a/api.js", "+++ b/api.js", "@@ -1,3 +1,3 @@", " export function formatGreeting(name) {", "-  return \"Hello \" + name;", "+  return \"Hello \" + String(name).trim();", " }", ""].join("\n");
  const bodyCs = collectCallSites(bodyRepo, bodyDiff);
  assert.ok(bodyCs.text.includes("caller.js:3"), "body-only edit must still surface unchanged caller: " + JSON.stringify(bodyCs.text));
  console.log("  PASS callsites body-only edit: enclosing exported symbol caller.js:3 collected");
  const origCs = fs.readFileSync(path.join(SELF_DIR, "callsites.mjs"), "utf8");
  const mutBody = path.join(tmp, "callsites-mut-body.mjs");
  const scanCall = "for (const line of content.split(/\\r?\\n/)) scanInterfaces(line, symbolsInFiles, routesInFiles, messagesInFiles);";
  assert.ok(origCs.includes(scanCall), "whole-file scan line must exist");
  fs.writeFileSync(mutBody, origCs.replace(scanCall, ""));
  const rMut3 = spawnSync("node", ["-e", "import(" + JSON.stringify("file://" + mutBody) + ").then((m) => { const cs = m.collectCallSites(" + JSON.stringify(bodyRepo) + ", " + JSON.stringify(bodyDiff) + "); process.exit(cs.text.includes('caller.js:3') ? 0 : 1); });"], { encoding: "utf8" });
  assert.notEqual(rMut3.status, 0, "whole-file-scan removal mutant must be caught");
  console.log("  CAUGHT mutant callsites-body-only-skip: caller missed when whole changed-file scan removed");
  // 5. Whole-file scan must not crowd interfaces changed in the diff out of the target cap
  const crowdRepo = path.join(tmp, "crowd-repo");
  fs.mkdirSync(crowdRepo, { recursive: true });
  const crowdRoutes = Array.from({ length: 15 }, (_, i) => 'app.get("/route' + i + '", () => {});');
  fs.writeFileSync(path.join(crowdRepo, "server.js"), crowdRoutes.join("\n") + "\nconst serverMode = 2;\n");
  fs.writeFileSync(path.join(crowdRepo, "util.js"), "export function newName() {}\n");
  fs.writeFileSync(path.join(crowdRepo, "c.js"), "import { oldName } from './util.js';\noldName();\n");
  const crowdDiff = [
    "diff --git a/server.js b/server.js", "--- a/server.js", "+++ b/server.js", "@@ -16,1 +16,1 @@", "-const serverMode = 1;", "+const serverMode = 2;",
    "diff --git a/util.js b/util.js", "--- a/util.js", "+++ b/util.js", "@@ -1,1 +1,1 @@", "-export function oldName() {}", "+export function newName() {}", "",
  ].join("\n");
  const crowdCs = collectCallSites(crowdRepo, crowdDiff);
  assert.ok(crowdCs.text.includes("c.js:2"), "diff-changed symbol caller must survive whole-file scan: " + JSON.stringify(crowdCs));
  console.log("  PASS callsites priority: diff-changed symbol caller c.js:2 kept alongside 15 routes from a whole changed file");
  const priorityOrder = "    ...allTargets.filter((t) => direct[t.kind].has(t.value)),\n    ...allTargets.filter((t) => !direct[t.kind].has(t.value)),";
  assert.ok(origCs.includes(priorityOrder), "priority order must exist");
  const mutPriority = path.join(tmp, "callsites-mut-priority.mjs");
  fs.writeFileSync(mutPriority, origCs.replace(priorityOrder, "    ...allTargets,"));
  const rMut4 = spawnSync("node", ["-e", "import(" + JSON.stringify("file://" + mutPriority) + ").then((m) => { const cs = m.collectCallSites(" + JSON.stringify(crowdRepo) + ", " + JSON.stringify(crowdDiff) + "); console.log(JSON.stringify(cs.targets)); process.exit(cs.text.includes('c.js:2') ? 0 : 1); });"], { encoding: "utf8" });
  assert.equal(rMut4.status, 1, "whole-file-first mutant must exit 1: " + rMut4.stderr);
  assert.ok(rMut4.stdout.includes('"/route14"') && !rMut4.stdout.includes('"oldName"'), "mutant must fail because routes crowded out oldName: " + rMut4.stdout);
  console.log("  CAUGHT mutant callsites-whole-file-first: 15 routes crowded the diff-changed symbol out of review context");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
