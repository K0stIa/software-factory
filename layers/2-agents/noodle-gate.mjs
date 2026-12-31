#!/usr/bin/env node
// Deterministic pre-merge gate runner for noodle-core Software Factory.
// Enforces diff-budget, Layers 4/5/6 inside sf-factory container, optional blind review,
// and optional SPEC acceptance coverage. Parks NOTES.md on any failure and exits non-zero.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { countDiffStats, parkTicket } from "./caps.mjs";
import { runBlindReview } from "./review.mjs";
import { checkAcceptance, parseChecklist } from "./acceptance.mjs";

const FACTORY_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");

function redactSecrets(text) {
  return String(text || "")
    .replace(/\b\d{8,11}:[A-Za-z0-9_-]{30,50}\b/g, "[REDACTED]")
    .replace(/\b(sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|xai-[A-Za-z0-9_-]{20,})\b/g, "[REDACTED]")
    .replace(/(Authorization:\s*Bearer\s+)[^\s"']+/gi, "$1[REDACTED]");
}

function parseArgs(argv) {
  const opts = {
    repo: process.cwd(),
    worktree: process.cwd(),
    ticket: "001-ticket",
    outDir: "evidence/layer2-gate",
    maxDiffLines: null,
    review: false,
    reviewFile: null,
    reviewCli: "claude",
    reviewModel: "claude-sonnet-5-5",
    acceptanceChecklist: null,
    verify: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo") opts.repo = argv[++i];
    else if (a === "--worktree") opts.worktree = argv[++i];
    else if (a === "--ticket") opts.ticket = argv[++i];
    else if (a === "--out") opts.outDir = argv[++i];
    else if (a === "--max-diff-lines") opts.maxDiffLines = Number(argv[++i]);
    else if (a === "--review") opts.review = true;
    else if (a === "--review-file") { opts.reviewFile = argv[++i]; opts.review = true; }
    else if (a === "--review-cli") opts.reviewCli = argv[++i];
    else if (a === "--review-model") opts.reviewModel = argv[++i];
    else if (a === "--acceptance-checklist") opts.acceptanceChecklist = argv[++i];
    else if (a === "--verify") {
      opts.verify = opts.verify || [];
      opts.verify.push(argv[++i]);
    }
  }
  return opts;
}

function computeDiff(repoRoot, worktreeRoot) {
  const r = spawnSync("diff", [
    "-ru", "-x", ".git", "-x", "node_modules", "-x", "secrets", "-x", "evidence", "-x", "bin", "-x", ".noodle", "-x", ".worktrees",
    repoRoot, worktreeRoot,
  ], { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
  return r.stdout || "";
}

function runGateContainer(worktreeRoot, outDir, cmd, idx, ticketId) {
  const name = ("sf-ngate-" + idx + "-" + ticketId.replace(/[^a-zA-Z0-9_.-]/g, "-") + "-" + process.pid).slice(0, 56);
  const mounts = [
    "-v", worktreeRoot + ":/work:Z",
    "-v", FACTORY_DIR + ":/sf-factory:ro,Z",
    "-v", outDir + ":/sf-evidence:Z",
  ];
  const nmPath = path.join(FACTORY_DIR, "node_modules");
  if (!fs.existsSync(path.join(worktreeRoot, "node_modules", ".bin")) && fs.existsSync(nmPath)) {
    fs.mkdirSync(path.join(worktreeRoot, "node_modules"), { recursive: true });
    mounts.push("-v", nmPath + ":/work/node_modules:ro,Z");
  }
  const r = spawnSync("podman", [
    "run", "--rm", "--name", name, "--network", "sf",
    "--userns", "keep-id", "--user", "1000:1000",
    "-e", "SF_FACTORY_DIR=/sf-factory", "-e", "NODE_PATH=/sf-factory/node_modules",
    ...mounts,
    "-w", "/work",
    "localhost/sf-factory:local",
    "sh", "-c", cmd,
  ], { encoding: "utf8", timeout: 240000, maxBuffer: 10 * 1024 * 1024 });
  return {
    cmd,
    ok: r.status === 0,
    code: r.status ?? 1,
    output: redactSecrets(((r.stdout || "") + "\n" + (r.stderr || "")).trim()),
  };
}

export async function runGates(opts) {
  const repoRoot = path.resolve(opts.repo);
  const worktreeRoot = path.resolve(opts.worktree);
  const outRoot = path.resolve(opts.outDir);
  const ticketOut = path.join(outRoot, opts.ticket);
  fs.mkdirSync(ticketOut, { recursive: true });

  const diffText = computeDiff(repoRoot, worktreeRoot);
  const diffStats = countDiffStats(diffText);
  fs.writeFileSync(path.join(ticketOut, "worker.diff"), redactSecrets(diffText));

  const gateResults = [];
  let allPass = true;
  let lastFailure = "";

  if (Number.isFinite(opts.maxDiffLines) && opts.maxDiffLines > 0 && diffStats.total > opts.maxDiffLines) {
    const msg = "diff-budget: " + diffStats.total + " changed lines (+" + diffStats.added + "/-" + diffStats.removed + ") exceeds cap " + opts.maxDiffLines;
    gateResults.push({ cmd: "diff-budget", ok: false, code: 1, output: msg });
    console.log("GATE [FAIL] diff-budget: " + msg);
    allPass = false;
    lastFailure = msg;
  }

  const cmds = opts.verify && opts.verify.length > 0 ? opts.verify : [
    "sh layers/4-codebase/check.sh",
    "sh layers/5-cleanup/check.sh",
    "node layers/6-proof/control.mjs --out /sf-evidence/layer2-gate",
  ];

  for (let i = 0; allPass && i < cmds.length; i++) {
    const res = runGateContainer(worktreeRoot, outRoot, cmds[i], i, opts.ticket);
    gateResults.push(res);
    console.log("GATE [" + (res.ok ? "PASS" : "FAIL") + "] " + res.cmd);
    if (!res.ok) {
      allPass = false;
      lastFailure = res.cmd + " (exit " + res.code + "):\n" + res.output.slice(0, 1200);
      console.log(res.output.slice(0, 800));
      break;
    }
  }

  if (allPass && (opts.review || opts.reviewFile)) {
    const rev = await runBlindReview({
      ticket: { id: opts.ticket, outcome: "Verify worktree diff", constraints: [] },
      diffText,
      workerCopy: worktreeRoot,
      ticketOutDir: ticketOut,
      round: 1,
      cli: opts.reviewCli,
      model: opts.reviewModel,
      reviewFile: opts.reviewFile,
      redactSecrets,
    });
    gateResults.push({ cmd: "blind-review", ok: rev.ok, code: rev.ok ? 0 : 1, output: rev.ok ? "PASS" : rev.findings.join(" | ") });
    console.log("GATE [" + (rev.ok ? "PASS" : "FAIL") + "] blind-review: " + (rev.ok ? "PASS" : rev.findings.join(" | ")));
    if (!rev.ok) {
      allPass = false;
      lastFailure = "blind-review FAIL: " + rev.findings.join("; ");
    }
  }

  if (allPass && opts.acceptanceChecklist) {
    const items = parseChecklist(fs.readFileSync(path.resolve(opts.acceptanceChecklist), "utf8"));
    const acc = checkAcceptance(worktreeRoot, items);
    const accItems = Array.isArray(acc) ? acc : [];
    const accMissing = accItems.filter((r) => !r.ok);
    const ok = accMissing.length === 0;
    gateResults.push({ cmd: "spec-acceptance", ok, code: ok ? 0 : 1, output: ok ? "PASS" : accMissing.map((m) => m.id + ": " + m.reason).join(" | ") });
    console.log("ACCEPTANCE: " + (ok ? "PASS " + accItems.length + "/" + accItems.length : "FAIL " + accMissing.length + "/" + accItems.length + " missing: " + accMissing.map((m) => m.id).join(", ")));
    if (!ok) {
      allPass = false;
      lastFailure = "spec-acceptance missing: " + accMissing.map((m) => m.id).join(", ");
    }
  }

  const result = {
    ticketId: opts.ticket,
    status: allPass ? "done" : "rejected",
    diffStats,
    gates: gateResults.map(({ cmd, ok, code }) => ({ cmd, ok, code })),
    ...(allPass ? {} : { failure: redactSecrets(lastFailure) }),
    verifiedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(ticketOut, "result.json"), JSON.stringify(result, null, 2) + "\n");

  if (!allPass) {
    const parkDir = parkTicket(outRoot, { id: opts.ticket }, {
      reason: "gate_failed",
      diffText: redactSecrets(diffText),
      diffStats,
      failedGate: lastFailure,
    });
    console.error("GATE STATUS: REJECTED " + opts.ticket + " (parked: " + parkDir + ")");
    return 1;
  }
  console.log("GATE STATUS: PASS " + opts.ticket + " (all deterministic gates passed)");
  return 0;
}

if (import.meta.url === "file://" + process.argv[1]) {
  const opts = parseArgs(process.argv);
  runGates(opts).then((code) => process.exit(code)).catch((err) => {
    console.error("NOODLE GATE ERROR:", err.message || err);
    process.exit(1);
  });
}
