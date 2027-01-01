#!/usr/bin/env node
// Layer 2 Noodle-Core Factory Driver.
// Replaces legacy orchestrate.mjs: builds/invokes vendored poteto/noodle (bin/noodle)
// with rootless Podman isolation, atomic ledger budget gating, deterministic pre-merge
// gates (noodle-gate.mjs), shift stop-time, structured parking, plan/acceptance validation,
// and morning digest generation.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { checkBudget, summarizeLedger, reserveForks, releaseReservation, refreshReservations, readLedger, budgetBeforeDispatch, markLedgerRun, DEFAULT_LEDGER } from "./ledger.mjs";
import { parseChecklist, checkAcceptance } from "./acceptance.mjs";
import { parsePlan, validatePlan, parseSingleTicket, validateReplannedTicket, ownerAnswersPath, hashDecision, loadOwnerAnswers } from "./plan.mjs";
import { parseStopDeadline, isPastDeadline, parkTicket, sanitizeBranchName, countDiffStats } from "./caps.mjs";
import { buildDigest } from "./digest.mjs";
import { runGates, runGateContainer, ensureTargetDeps, ensureTargetBrowsers, resolveGateTimeoutMs, nextAttemptNumber, writeGateStepLog } from "./noodle-gate.mjs";
import { buildBlindReviewPrompt, formatFinding, loadReviewPolicy, parseReviewVerdict } from "./review.mjs";
import { collectCallSites } from "./callsites.mjs";

const FACTORY_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const NOODLE_BIN = path.join(FACTORY_DIR, "bin", "noodle");

export function redactSecrets(text) {
  return String(text || "")
    .replace(/\b\d{8,11}:[A-Za-z0-9_-]{30,50}\b/g, "[REDACTED]")
    .replace(/\b(sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|xai-[A-Za-z0-9_-]{20,})\b/g, "[REDACTED]")
    .replace(/(Authorization:\s*Bearer\s+)[^\s"']+/gi, "$1[REDACTED]");
}

function goBinary() {
  const homeGo = path.join(os.homedir(), ".local", "go", "bin", "go");
  if (fs.existsSync(homeGo)) return homeGo;
  return "go";
}

function resolveMergeTargetBranch(repoRoot, explicit) {
  if (explicit) return explicit;
  const cur = spawnSync("git", ["-C", repoRoot, "branch", "--show-current"], { encoding: "utf8" });
  const name = (cur.stdout || "").trim();
  return name || null;
}

function buildMergeGateEnv(ticket, opts) {
  const env = { ...process.env };
  const gto = ticket.gateTimeoutMs || opts.gateTimeoutMs;
  if (Number.isFinite(gto) && gto > 0) env.SF_GATE_TIMEOUT_MS = String(Math.floor(gto));
  if (Array.isArray(ticket.verify) && ticket.verify.length > 0) {
    env.SF_VERIFY_CMDS = JSON.stringify(ticket.verify);
  }
  return env;
}
function ensureNoodleBinary() {
  if (fs.existsSync(NOODLE_BIN)) return NOODLE_BIN;
  fs.mkdirSync(path.dirname(NOODLE_BIN), { recursive: true });
  const uiDir = path.join(FACTORY_DIR, "noodle", "ui", "dist", "client");
  fs.mkdirSync(uiDir, { recursive: true });
  if (!fs.existsSync(path.join(uiDir, "index.html"))) fs.writeFileSync(path.join(uiDir, ".keep"), "");
  const r = spawnSync(goBinary(), ["build", "-o", NOODLE_BIN, "."], {
    cwd: path.join(FACTORY_DIR, "noodle"),
    encoding: "utf8",
    timeout: 180000,
  });
  if (r.status !== 0) {
    throw new Error("Failed to build bin/noodle: " + (r.stderr || r.stdout));
  }
  return NOODLE_BIN;
}

function parseArgs(argv) {
  const opts = {
    ticket: "layers/2-agents/tickets/001-counter-reset.json",
    queue: null,
    repo: process.cwd(),
    mode: "check",
    ledger: process.env.SF_LEDGER || DEFAULT_LEDGER,
    budgetUsd: process.env.SF_BUDGET_USD ? Number(process.env.SF_BUDGET_USD) : null,
    outDir: "evidence/layer2",
    maxDiffLines: null,
    stopAt: null,
    maxMinutes: null,
    review: false,
    reviewFile: null,
    reviewPasses: process.env.SF_REVIEW_PASSES || null,
    reviewPolicy: process.env.SF_REVIEW_POLICY || null,
    reviewProvider: process.env.SF_REVIEW_PROVIDER || null,
    reviewModel: process.env.SF_REVIEW_MODEL || null,
    acceptance: false,
    acceptanceChecklist: null,
    acceptanceRounds: 2,
    apply: false,
    retries: 0,
    branchPrefix: null,
    plan: false,
    planFile: null,
    replanFile: null,
    answersFile: null,
    planRounds: 2,
    planDir: null,
    resume: false,
    commit: false,
    ticketExplicit: false,
    acceptCli: "claude",
    acceptModel: "claude-sonnet-5-5",
    targetBranch: null,
    keepGoing: true,
    forks: 1,
    provider: process.env.SF_PROVIDER || null,
    concurrency: 1,
    concurrencyExplicit: false,
    gateTimeoutMs: process.env.SF_GATE_TIMEOUT_MS ? Number(process.env.SF_GATE_TIMEOUT_MS) : null,
    workerTimeoutMs: process.env.SF_WORKER_TIMEOUT_MS ? Number(process.env.SF_WORKER_TIMEOUT_MS) : null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--ticket") { opts.ticket = argv[++i]; opts.ticketExplicit = true; }
    else if (a === "--queue") opts.queue = argv[++i];
    else if (a === "--repo") opts.repo = argv[++i];
    else if (a === "--mode") opts.mode = argv[++i];
    else if (a === "--ledger") opts.ledger = argv[++i];
    else if (a === "--budget-usd") opts.budgetUsd = Number(argv[++i]);
    else if (a === "--out") opts.outDir = argv[++i];
    else if (a === "--max-diff-lines") opts.maxDiffLines = Number(argv[++i]);
    else if (a === "--stop-at") opts.stopAt = argv[++i];
    else if (a === "--max-minutes") opts.maxMinutes = Number(argv[++i]);
    else if (a === "--review") opts.review = true;
    else if (a === "--review-file") { opts.reviewFile = argv[++i]; opts.review = true; }
    else if (a === "--review-passes") { opts.reviewPasses = argv[++i]; opts.review = true; }
    else if (a === "--review-policy") { opts.reviewPolicy = argv[++i]; }
    else if (a === "--review-provider") opts.reviewProvider = argv[++i];
    else if (a === "--review-model") opts.reviewModel = argv[++i];
    else if (a === "--acceptance") opts.acceptance = true;
    else if (a === "--acceptance-checklist") opts.acceptanceChecklist = argv[++i];
    else if (a === "--acceptance-rounds") opts.acceptanceRounds = Number(argv[++i]) || 0;
    else if (a === "--plan") opts.plan = true;
    else if (a === "--plan-file") opts.planFile = argv[++i];
    else if (a === "--replan-file") opts.replanFile = argv[++i];
    else if (a === "--answers") opts.answersFile = argv[++i];
    else if (a === "--target-branch") opts.targetBranch = argv[++i];
    else if (a === "--gate-timeout-ms") opts.gateTimeoutMs = Number(argv[++i]);
    else if (a === "--worker-timeout-ms") opts.workerTimeoutMs = Number(argv[++i]);
    else if (a === "--plan-rounds") opts.planRounds = Math.max(0, Number(argv[++i]) || 0);
    else if (a === "--plan-dir") opts.planDir = argv[++i];
    else if (a === "--resume") opts.resume = true;
    else if (a === "--commit") opts.commit = true;
    else if (a === "--apply") opts.apply = true;
    else if (a === "--branch-prefix") opts.branchPrefix = argv[++i];
    else if (a === "--forks") {
      const raw = argv[++i];
      if (!raw || !/^[1-9][0-9]*$/.test(raw)) throw new Error("--forks must be a positive integer");
      opts.forks = checkForks(Number(raw));
    }
    else if (a === "--concurrency") { opts.concurrency = Math.max(1, Number(argv[++i]) || 1); opts.concurrencyExplicit = true; }
    else if (a === "--retries") opts.retries = Math.max(0, Number(argv[++i]) || 0);
    else if (a === "--provider") opts.provider = argv[++i];
    else throw new Error("Unknown argument: " + a + " (refusing to ignore it)");
  }
  if (opts.provider !== null && !PROVIDERS.has(opts.provider)) {
    throw new Error("Unknown --provider: " + opts.provider + " (allowed: " + Array.from(PROVIDERS).join(", ") + ")");
  }
  if (opts.reviewProvider !== null && !PROVIDERS.has(opts.reviewProvider)) {
    throw new Error("Unknown --review-provider: " + opts.reviewProvider + " (allowed: " + Array.from(PROVIDERS).join(", ") + ")");
  }
  const explicitReviewModel = opts.reviewModel;
  if (opts.provider !== null && opts.provider !== "claude") {
    const m = PROVIDER_MODELS[opts.provider];
    opts.acceptCli = opts.provider;
    opts.acceptModel = m.lead;
    opts.reviewCli = opts.provider;
    opts.reviewModel = m.lead;
  }
  if (opts.reviewProvider !== null) {
    opts.reviewCli = opts.reviewProvider;
    opts.reviewModel = explicitReviewModel || (PROVIDER_MODELS[opts.reviewProvider]?.lead ?? "claude-sonnet-5-5");
  } else if (explicitReviewModel !== null) {
    opts.reviewModel = explicitReviewModel;
  }
  return opts;
}

const PROVIDERS = new Set(["claude", "codex", "grok"]);
const PROVIDER_MODELS = {
  codex: { lead: "gpt-6.2-sol", worker: "gpt-6.2-sol", owns: (m) => m.startsWith("gpt-") },
  grok: { lead: "grok-4.7", worker: "grok-4.7", owns: (m) => m.startsWith("grok-") },
};

// --provider (or SF_PROVIDER) overrides the provider of every agent in the run:
// lead brief, worker, forks, blind review, planning and acceptance leads.
// A model that belongs to another provider is replaced by the chosen provider's model for that role.
function applyProvider(ticket, opts) {
  const m = PROVIDER_MODELS[opts.provider];
  if (!m) return ticket;
  const pick = (model, fallback) => (typeof model === "string" && m.owns(model) ? model : fallback);
  return {
    ...ticket,
    cli: opts.provider,
    model: pick(ticket.model, m.worker),
    leadCli: opts.provider,
    leadModel: pick(ticket.leadModel, m.lead),
  };
}

// Single agent dispatch path: bin/noodle dispatch -> PodmanDispatcher, which owns
// container isolation, the read-only lead mount and the atomic ledger reservation
// before spawn. The driver never starts an agent container itself.
// Never overwrite a Codex raw log from an earlier run in the same out dir.
function nextRawLogPath(dir, base) {
  let p = path.join(dir, base + ".codex.ndjson");
  for (let n = 2; fs.existsSync(p); n++) p = path.join(dir, base + ".run" + n + ".codex.ndjson");
  return p;
}

function dispatchAgent({ role, cli, model, workDir, prompt, budgetUsd, name, ledger, timeoutMs, runBudgetUsd = null, rawLog = null }) {
  const noodleBin = ensureNoodleBinary();
  const promptFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sf-noodle-prompt-")), "prompt.txt");
  fs.writeFileSync(promptFile, prompt, { mode: 0o600 });
  try {
    return spawnSync(noodleBin, [
      "dispatch",
      "--role", role,
      "--provider", cli || "claude",
      "--model", model || "claude-haiku-5-5",
      "--worktree", workDir,
      "--prompt-file", promptFile,
      "--budget-usd", String(budgetUsd),
      "--name", String(name),
    ], {
      encoding: "utf8",
      timeout: timeoutMs || 300000,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, SF_FACTORY_DIR: FACTORY_DIR, SF_LEDGER: path.resolve(ledger), ...(runBudgetUsd != null ? { SF_BUDGET_USD: String(runBudgetUsd) } : {}), ...(rawLog ? { SF_AGENT_RAW_LOG: rawLog } : {}) },
    });
  } finally {
    fs.rmSync(path.dirname(promptFile), { recursive: true, force: true });
  }
}

function readGateFailure(outRoot, ticketId) {
  const result = path.join(outRoot, ticketId, "result.json");
  if (fs.existsSync(result)) {
    const { failure } = JSON.parse(fs.readFileSync(result, "utf8"));
    if (failure) return failure;
  }
  const notes = path.join(outRoot, "parked", ticketId, "NOTES.md");
  if (fs.existsSync(notes)) return fs.readFileSync(notes, "utf8");
  return "gate failed";
}

function validateTicket(t) {
  if (!t || typeof t !== "object") throw new Error("Ticket must be a JSON object");
  for (const k of ["id", "outcome", "constraints", "verify", "budgetUsd"]) {
    if (t[k] === undefined || t[k] === null) throw new Error("Ticket missing required field: " + k);
  }
  if (t.forks !== undefined) checkForks(t.forks);
  return t;
}

function verifyReadOnlyLead(repoRoot) {
  const name = ("sf-noodle-lead-" + process.pid + "-" + Math.random().toString(36).slice(2, 6)).slice(0, 56);
  const r = spawnSync("podman", [
    "run", "--rm", "--name", name, "--network", "sf",
    "--userns", "keep-id", "--user", "1000:1000",
    "-v", repoRoot + ":/work:ro,Z",
    "-w", "/work",
    "localhost/sf-agent:local",
    "sh", "-c", "touch /work/.lead-write-test 2>&1 && exit 1 || echo PASS lead-readonly write-blocked",
  ], { encoding: "utf8", timeout: 60000 });
  if (r.status !== 0 || !(r.stdout || "").includes("PASS lead-readonly")) {
    throw new Error("Lead read-only check failed: " + (r.stdout || "") + (r.stderr || ""));
  }
  console.log("PASS lead-readonly write-blocked");
}

function copyRepoIsolated(repoRoot) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-noodle-wt-"));
  const skip = new Set(["node_modules", "evidence", "secrets", ".git", "bin", ".noodle", ".worktrees"]);
  const options = { recursive: true };
  if (fs.existsSync(path.join(repoRoot, ".git"))) {
    // Tracked files and untracked files that Git does not ignore; ignored build outputs
    // can exceed the free space in tmpfs. A linked worktree has a .git file.
    const listed = spawnSync("git", ["-C", repoRoot, "ls-files", "-co", "--exclude-standard", "-z"], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (listed.status !== 0) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw new Error("Failed to list repository files: " + (listed.stderr || listed.error?.message || listed.status));
    }
    const included = new Set();
    const nestedRepos = [];
    for (const file of listed.stdout.split("\0")) {
      if (!file) continue;
      if (file.endsWith("/")) nestedRepos.push(file);
      const name = file.endsWith("/") ? file.slice(0, -1) : file;
      included.add(name);
      for (let i = name.indexOf("/"); i !== -1; i = name.indexOf("/", i + 1)) {
        included.add(name.slice(0, i));
      }
    }
    options.filter = (src) => {
      const rel = path.relative(repoRoot, src).split(path.sep).join("/");
      return included.has(rel) || nestedRepos.some((dir) => rel.startsWith(dir));
    };
  }
  for (const entry of fs.readdirSync(repoRoot)) {
    if (skip.has(entry)) continue;
    fs.cpSync(path.join(repoRoot, entry), path.join(tmp, entry), options);
  }
  return tmp;
}



function isBudgetRefusal(run) {
  const text = String((run && run.stdout) || "") + "\n" + String((run && run.stderr) || "");
  return (run && run.status === 2) || /budget cap exceeded/i.test(text) || /budget cap would be exceeded/i.test(text) || /run-count cap/i.test(text);
}

function allowDispatch(ticket, opts, requestedUsd, ignoreReservations = false, forks = 1, shareCount = 1) {
  const b = budgetBeforeDispatch(opts.ledger, {
    runBudgetUsd: opts.budgetUsd,
    ticketId: ticket.id,
    ticketBudgetUsd: ticket.budgetUsd * forks,
    requestedUsd,
    ignoreReservations,
    shareCount,
  });
  if (!b.ok) {
    console.error(b.reason);
    return null;
  }
  return b.budgetUsd;
}

async function runSingleTicket(ticket, opts) {
  ticket = applyProvider(ticket, opts);
  const count = forkCount(ticket, opts);
  if (count > 1) return runForkedTicket(ticket, opts, count);
  return runOneTicket(ticket, opts);
}

async function runOneTicket(ticket, opts) {
  const repoRoot = path.resolve(opts.repo);
  const outRoot = path.resolve(opts.outDir);
  fs.mkdirSync(outRoot, { recursive: true });

  // 1. Atomic budget admission check
  const budget = checkBudget(opts.ledger, opts.budgetUsd, ticket.budgetUsd);
  if (!budget.ok) {
    console.error("LEAD REFUSED (BUDGET BLOCKED): budget cap would be exceeded ($" + budget.summary.totalUsd + " + $" + ticket.budgetUsd + " > $" + budget.summary.budgetUsd + ")");
    return { status: "budget_blocked", exitCode: 2 };
  }
  console.log("LEAD BUDGET OK: $" + budget.summary.totalUsd + "/$" + budget.summary.budgetUsd + " (ticket cap $" + ticket.budgetUsd + ")");

  // 2. Verify read-only lead isolation holds; offline checks do not need noodle
  const isLive = opts.mode === "demo" || opts.mode === "run";
  const needsNoodle = isLive || (opts.review && !opts.reviewFile);
  const noodleBin = needsNoodle ? ensureNoodleBinary() : null;
  if (needsNoodle) {
    const ver = spawnSync(noodleBin, ["--version"], { encoding: "utf8" });
    console.log("NOODLE CORE: " + (ver.stdout || "").trim());
  }
  verifyReadOnlyLead(repoRoot);

  // 3. Create isolated worker copy or real git worktree via bin/noodle
  let workDir = null;
  let wtName = null;
  let wtBaseSha = null;
  let leadBrief = "Split: 1 worker ticket (" + ticket.id + ") -> " + ticket.outcome;
  let lastGateFailure = "";
  try {
    if (isLive && fs.existsSync(path.join(repoRoot, ".git"))) {
      wtName = "sf-" + ticket.id.replace(/[^a-zA-Z0-9_-]/g, "-") + "-" + process.pid;
      const createArgs = ["worktree", "create", wtName];
      if (opts.targetBranch) createArgs.push("--from", opts.targetBranch);
      const cr = spawnSync(noodleBin, createArgs, { cwd: repoRoot, encoding: "utf8" });
      if (cr.status !== 0) {
        throw new Error("noodle worktree create failed: " + (cr.stderr || cr.stdout));
      }
      workDir = path.join(repoRoot, ".worktrees", wtName);
      console.log("NOODLE WORKTREE CREATED: " + wtName + " (" + workDir + ")");
      wtBaseSha = spawnSync("git", ["-C", workDir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim() || null;
    } else {
      workDir = copyRepoIsolated(repoRoot);
    }

    if (isLive) {
      // Lead brief: the read-only lead restates the goal and writes a 3-bullet worker brief.
      const leadPrompt = [
        "You are the Lead agent. You NEVER write code. Describe only the implementation; the factory runs verification gates and records video proof after the worker exits. If the ticket outcome intentionally changes existing behavior, name in the brief any existing tests that encode the old behavior and must be updated to assert the new contract. Restate the goal in 1 sentence and output a 3-bullet worker brief for this ticket:",
        JSON.stringify({ id: ticket.id, outcome: ticket.outcome, constraints: ticket.constraints, files: ticket.files || [] }),
      ].join("\n");
      const leadBudget = allowDispatch(ticket, opts, Math.min(0.25, ticket.budgetUsd));
      if (leadBudget == null) return { status: "budget_stop", exitCode: 2 };
      const leadRun = dispatchAgent({
        role: "lead",
        cli: ticket.leadCli || ticket.cli || "claude",
        model: ticket.leadModel || ticket.model || "claude-haiku-5-5",
        workDir: repoRoot,
        prompt: leadPrompt,
        budgetUsd: leadBudget,
        name: ticket.id + "-lead",
        ledger: opts.ledger,
        timeoutMs: 300000,
        runBudgetUsd: opts.budgetUsd,
      });
      if (leadRun.status !== 0) {
        console.error("FAIL lead LLM split:", redactSecrets((leadRun.stdout || "") + "\n" + (leadRun.stderr || "")).slice(0, 1200));
        return { status: isBudgetRefusal(leadRun) ? "budget_stop" : "error", exitCode: isBudgetRefusal(leadRun) ? 2 : 1 };
      }
      leadBrief = redactSecrets((leadRun.stdout || "").trim());
    }
    if (isLive) console.log("LEAD SPLIT:\n" + leadBrief);

    let gateCode = 1;
    let previousGateFailure = "";
    const maxAttempts = isLive ? opts.retries + 1 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (opts.mode === "reject-mutant") {
      const target = path.join(workDir, "app/src/features/counter/Counter.tsx");
      const orig = fs.readFileSync(target, "utf8");
      const broken = orig
        .replace('import { useState } from "react";', 'import { useState, useEffect } from "react";')
        .replace("const [count, setCount] = useState(0);", "const [count, setCount] = useState(0);\n  useEffect(() => {}, [count]);");
      fs.writeFileSync(target, broken);
      console.log("MUTANT worker planted forbidden useEffect");
    } else if (isLive) {
      const promptParts = [
        "Before editing, restate the goal and smallest change in 2 lines.",
        "Ticket " + ticket.id + ": " + ticket.outcome,
        "Lead brief:\n" + leadBrief,
        "Constraints:",
        ...(ticket.constraints || []).map((c) => "- " + c),
      ];
      if (Array.isArray(ticket.files) && ticket.files.length > 0) promptParts.push("Target files: " + ticket.files.join(", "));
      if (lastGateFailure) promptParts.push("Previous attempt failed verification. Fix the root cause:\n" + lastGateFailure);
      promptParts.push("When the ticket outcome intentionally changes existing behavior, update existing tests asserting the old behavior to assert the new contract, add regression tests that fail without the fix, and never skip or weaken unrelated assertions.");
      promptParts.push("Your isolated worktree is mounted at /work (parent .git metadata is intentionally outside the container, so do not run git commands — edit files directly in /work and exit).");
      promptParts.push("Implement the minimal clean change now and exit. The factory runs verification gates and records any video proof after you exit; do not install browsers or other tools.");
      const workerBudget = allowDispatch(ticket, opts, ticket.budgetUsd);
      if (workerBudget == null) return { status: "budget_stop", exitCode: 2 };
      const ar = dispatchAgent({
        role: "worker",
        cli: ticket.cli || "claude",
        model: ticket.model || "claude-haiku-5-5",
        workDir,
        prompt: promptParts.join("\n"),
        budgetUsd: workerBudget,
        name: ticket.id,
        ledger: opts.ledger,
        timeoutMs: ticket.timeoutMs || opts.workerTimeoutMs || 600000,
        runBudgetUsd: opts.budgetUsd,
        rawLog: nextRawLogPath(outRoot, ticket.id + "-worker-attempt-" + attempt),
      });
      fs.writeFileSync(path.join(outRoot, ticket.id + "-worker.log"), redactSecrets((ar.stdout || "") + "\n" + (ar.stderr || "")));
      if (ar.status !== 0) {
        console.error("WORKER FAILED exit=" + ar.status + (ar.error ? " (" + ar.error.message + ")" : ""));
        return { status: "rejected", exitCode: ar.status === 2 ? 2 : 1 };
      }
      console.log("PASS worker finished (attempt " + attempt + "/" + maxAttempts + ")");
      spawnSync("git", ["-C", workDir, "add", "-A"], { encoding: "utf8" });
      const st = spawnSync("git", ["-C", workDir, "status", "--porcelain"], { encoding: "utf8" });
      if ((st.stdout || "").trim()) {
        spawnSync("git", ["-C", workDir, "-c", "user.name=sf-factory", "-c", "user.email=sf-factory@localhost", "commit", "-m", "feat(noodle): apply ticket " + ticket.id], { encoding: "utf8" });
      } else if (wtBaseSha && spawnSync("git", ["-C", workDir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim() === wtBaseSha) {
        gateCode = 1;
        lastGateFailure = "Worker made no file changes in /work. Edit the target files directly without running git commands.";
        console.log("GATE [FAIL] empty-diff: " + lastGateFailure);
        if (attempt < maxAttempts) console.log("RETRY: attempt " + attempt + "/" + maxAttempts + " produced no diff");
        continue;
      }
    }

    // 4. Deterministic pre-merge gates (diff-cap, Layers 4/5/6, optional blind review)
    fs.rmSync(path.join(outRoot, ticket.id, "result.json"), { force: true });
    gateCode = await runGates({
      repo: repoRoot,
      worktree: workDir,
      baseSha: wtBaseSha,
      ticket: ticket.id,
      ticketOutcome: ticket.outcome,
      ticketConstraints: ticket.constraints || [],
      outDir: outRoot,
      maxDiffLines: Number.isFinite(ticket.maxDiffLines) ? ticket.maxDiffLines : opts.maxDiffLines,
      review: opts.review,
      reviewFile: opts.reviewFile,
      ticketFiles: ticket.files || [],
      reviewPasses: ticket.reviewPasses || opts.reviewPasses || null,
      reviewPolicy: opts.reviewPolicy || null,
      reviewCli: opts.reviewCli || "claude",
      reviewModel: opts.reviewModel || null,
      gateTimeoutMs: ticket.gateTimeoutMs || opts.gateTimeoutMs,
      ledger: opts.ledger,
      ticketBudgetUsd: ticket.budgetUsd,
      runBudgetUsd: opts.budgetUsd,
      verify: (isLive || !fs.existsSync(path.join(repoRoot, "layers/4-codebase/check.sh"))) ? ticket.verify : null,
    });
    if (gateCode === 0) break;
    let gateStatus = "rejected";
    try { gateStatus = JSON.parse(fs.readFileSync(path.join(outRoot, ticket.id, "result.json"), "utf8")).status || "rejected"; } catch {}
    if (gateStatus === "scope_escalation") {
      console.error("LEAD STATUS: SCOPE_ESCALATION ticket " + ticket.id + " (parked for owner decision; no retry)");
      return { status: "scope_escalation", exitCode: 1 };
    }
    if (gateStatus === "budget_stop") {
      console.error("LEAD STATUS: BUDGET STOP ticket " + ticket.id);
      return { status: "budget_stop", exitCode: 2 };
    }
    lastGateFailure = readGateFailure(outRoot, ticket.id);
    if (attempt < maxAttempts) console.log("RETRY: attempt " + attempt + "/" + maxAttempts + " failed gates");
    if (lastGateFailure && lastGateFailure === previousGateFailure) {
      console.log("RETRY STOP: attempt " + attempt + " failed the same gate with the same output; retrying cannot help");
      break;
    }
    previousGateFailure = lastGateFailure;
    }
    if (gateCode !== 0) {
      console.error("LEAD STATUS: REJECTED ticket " + ticket.id + " (deterministic gate blocked merge)");
      return { status: "rejected", exitCode: 1 };
    }

    // 5a. Branch-per-ticket: verified commits go to <prefix><id>; the base branch stays untouched.
    if (isLive && wtName && opts.branchPrefix && opts.apply) {
      const branch = sanitizeBranchName(opts.branchPrefix, ticket.id);
      const baseRef = spawnSync("git", ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
      const tip = spawnSync("git", ["-C", workDir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
      const baseTip = spawnSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
      if (tip !== baseTip) {
        const br = spawnSync("git", ["-C", repoRoot, "branch", "-f", branch, tip], { encoding: "utf8" });
        if (br.status !== 0) throw new Error("branch-per-ticket failed: " + (br.stderr || br.stdout));
      }
      console.log("BRANCH COMMIT: " + branch + " @ " + (tip !== baseTip ? tip : "no-changes") + " (restored " + baseRef + ")");
    } else
    // 5. Merge verified worktree via bin/noodle worktree merge (into target branch if specified)
    if (isLive && wtName) {
      const mergeTarget = resolveMergeTargetBranch(repoRoot, opts.targetBranch);
      const mergeArgs = ["worktree", "merge", wtName];
      if (mergeTarget) mergeArgs.push("--into", mergeTarget);
      const mr = spawnSync(noodleBin, mergeArgs, { cwd: repoRoot, encoding: "utf8", env: buildMergeGateEnv(ticket, opts) });
      if (mr.status !== 0) {
        throw new Error("noodle worktree merge failed: " + (mr.stderr || mr.stdout));
      }
      console.log("NOODLE WORKTREE MERGED: " + wtName + (opts.targetBranch ? " -> " + opts.targetBranch : ""));
      wtName = null; // already cleaned up by merge
    }

    console.log("LEAD STATUS: DONE ticket " + ticket.id + " (all gates passed)");
    return { status: "done", exitCode: 0 };
  } finally {
    if (wtName) {
      spawnSync(noodleBin, ["worktree", "cleanup", wtName, "--force"], { cwd: repoRoot, encoding: "utf8" });
    } else if (workDir && !isLive) {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
}


// ---------------------------------------------------------------------------
// Optional best-of-N forks (off by default: --forks 1). Each fork gets its own
// worktree and its own bin/noodle dispatch session that claims one of the N
// reservations made atomically before any fork starts. Only the winner goes
// through bin/noodle worktree merge; losing worktrees are cleaned up.
// ---------------------------------------------------------------------------

function checkForks(n) {
  if (!Number.isInteger(n) || n < 1) throw new Error("forks must be a positive integer, got " + JSON.stringify(n));
  return n;
}

function forkCount(ticket, opts) {
  return checkForks(ticket.forks !== undefined ? ticket.forks : (opts.forks ?? 1));
}

function dispatchAgentAsync(args) {
  return new Promise((resolve) => {
    const { role, cli, model, workDir, prompt, budgetUsd, name, ledger, timeoutMs, reservation } = args;
    let noodleBin;
    try { noodleBin = ensureNoodleBinary(); } catch (err) { resolve({ status: 1, stdout: "", stderr: String(err.message) }); return; }
    const promptDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-noodle-prompt-"));
    const promptFile = path.join(promptDir, "prompt.txt");
    fs.writeFileSync(promptFile, prompt, { mode: 0o600 });
    const env = { ...process.env, SF_FACTORY_DIR: FACTORY_DIR, SF_LEDGER: path.resolve(ledger) };
    if (args.runBudgetUsd != null) env.SF_BUDGET_USD = String(args.runBudgetUsd);
    if (reservation) env.SF_FORK_RESERVATION = reservation;
    if (args.rawLog) env.SF_AGENT_RAW_LOG = args.rawLog;
    const child = spawn(noodleBin, [
      "dispatch", "--role", role, "--provider", cli || "claude", "--model", model || "claude-haiku-5-5",
      "--worktree", workDir, "--prompt-file", promptFile, "--budget-usd", String(budgetUsd), "--name", String(name),
    ], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, timeoutMs || 300000);
    child.on("error", (err) => { stderr += err.message; });
    child.on("close", (code) => {
      clearTimeout(timer);
      fs.rmSync(promptDir, { recursive: true, force: true });
      resolve({ status: timedOut ? null : (code ?? 1), stdout, stderr, timedOut });
    });
  });
}

// Only gate-passing forks are ranked: smallest net diff, then fastest verification,
// then lowest cost, then lowest fork number.
function compareForks(a, b) {
  const net = (f) => f.diffStats.added - f.diffStats.removed;
  return net(a) - net(b) || a.gateMs - b.gateMs || a.costUsd - b.costUsd || a.index - b.index;
}

function forkDiff(repoRoot, workDir, baseSha) {
  if (baseSha) {
    spawnSync("git", ["-C", workDir, "add", "-A"], { encoding: "utf8" });
    return spawnSync("git", ["-C", workDir, "diff", "--cached", baseSha], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).stdout || "";
  }
  return spawnSync("diff", ["-ruN", "-x", ".git", "-x", "node_modules", "-x", "secrets", "-x", "evidence", "-x", "bin", "-x", ".noodle", "-x", ".worktrees", repoRoot, workDir], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).stdout || "";
}

async function reviewFork(ticket, f, opts, round, ledger) {
  let raw;
  if (opts.reviewFile) {
    raw = fs.readFileSync(path.resolve(opts.reviewFile), "utf8");
  } else {
    const reviewBudget = allowDispatch(ticket, opts, Math.min(2, ticket.budgetUsd), true, forkCount(ticket, opts));
    if (reviewBudget == null) return { ok: false, verdict: "BUDGET_STOP", findings: ["BUDGET STOP"], budgetStop: true };
    const rr = await dispatchAgentAsync({
      role: "lead", cli: opts.reviewCli || "claude", model: opts.reviewModel || "claude-sonnet-5-5",
      workDir: f.workDir, prompt: buildBlindReviewPrompt(ticket, f.diffText, { callSites: redactSecrets(collectCallSites(f.workDir, f.diffText).text) }),
      budgetUsd: reviewBudget, name: ticket.id + "-" + f.id + "-review", ledger, timeoutMs: 180000,
      runBudgetUsd: opts.budgetUsd,
    });
    raw = (rr.stdout || "") + (rr.status !== 0 ? "\n" + (rr.stderr || "") : "");
  }
  raw = redactSecrets(raw);
  fs.writeFileSync(path.join(f.outDir, "review-round-" + round + ".txt"), raw);
  const policy = loadReviewPolicy({ repoRoot: opts.repo, policyPath: opts.reviewPolicy });
  const parsed = parseReviewVerdict(raw, policy);
  for (const adv of parsed.advisories || []) {
    console.log("ADVISORY [blind-review/" + f.id + "] " + formatFinding(adv));
  }
  fs.writeFileSync(path.join(f.outDir, "review-findings.json"), JSON.stringify({ verdict: parsed.verdict, policy, blocking: parsed.blocking, advisories: parsed.advisories, escalations: parsed.escalations }, null, 2) + "\n");
  return { ok: parsed.verdict === "PASS", verdict: parsed.verdict, findings: parsed.findings || [], advisories: parsed.advisories || [], escalations: parsed.escalations || [] };
}

async function runForkedTicket(ticket, opts, count) {
  const repoRoot = path.resolve(opts.repo);
  const outRoot = path.resolve(opts.outDir);
  const ledgerPath = path.resolve(opts.ledger);
  fs.mkdirSync(outRoot, { recursive: true });
  const isLive = opts.mode === "demo" || opts.mode === "run";
  const ticketOut = path.join(outRoot, ticket.id);

  // 1. Reserve every fork (plus the lead brief) atomically, before any container.
  const leadUsd = isLive ? Math.min(0.25, ticket.budgetUsd) : 0;
  const pre = checkBudget(ledgerPath, opts.budgetUsd, ticket.budgetUsd * count + leadUsd);
  let reserved = pre.ok
    ? reserveForks(ledgerPath, { count, estUsd: ticket.budgetUsd, budgetUsd: opts.budgetUsd, ticket: ticket.id, cli: ticket.cli || "claude", model: ticket.model || "claude-haiku-5-5" })
    : pre;
  if (!reserved.ok) {
    console.error("LEAD REFUSED (BUDGET BLOCKED): " + count + " forks: " + reserved.reason);
    return { status: "budget_blocked", exitCode: 2 };
  }
  console.log("FORKS RESERVED: " + count + " x $" + ticket.budgetUsd + " for ticket " + ticket.id);
  const group = reserved.forks;
  const needsNoodle = isLive || (opts.review && !opts.reviewFile);
  const noodleBin = needsNoodle ? ensureNoodleBinary() : null;
  const forks = [];
  try {
    if (needsNoodle) {
      const ver = spawnSync(noodleBin, ["--version"], { encoding: "utf8" });
      console.log("NOODLE CORE: " + (ver.stdout || "").trim());
    }
    verifyReadOnlyLead(repoRoot);

    let leadBrief = "Split: 1 worker ticket (" + ticket.id + ") -> " + ticket.outcome;
    if (isLive) {
      const leadPrompt = [
        "You are the Lead agent. You NEVER write code. Describe only the implementation; the factory runs verification gates and records video proof after the worker exits. Restate the goal in 1 sentence and output a 3-bullet worker brief for this ticket:",
        JSON.stringify({ id: ticket.id, outcome: ticket.outcome, constraints: ticket.constraints, files: ticket.files || [] }),
      ].join("\n");
      const leadBudget = allowDispatch(ticket, opts, Math.min(0.25, ticket.budgetUsd), true, count);
      if (leadBudget == null) return { status: "budget_stop", exitCode: 2 };
      const leadRun = dispatchAgent({
        role: "lead", cli: ticket.leadCli || ticket.cli || "claude", model: ticket.leadModel || ticket.model || "claude-haiku-5-5",
        workDir: repoRoot, prompt: leadPrompt, budgetUsd: leadBudget, name: ticket.id + "-lead", ledger: ledgerPath, timeoutMs: 300000,
        runBudgetUsd: opts.budgetUsd,
      });
      if (leadRun.status !== 0) {
        console.error("FAIL lead LLM split:", redactSecrets((leadRun.stdout || "") + "\n" + (leadRun.stderr || "")).slice(0, 1200));
        return { status: isBudgetRefusal(leadRun) ? "budget_stop" : "error", exitCode: isBudgetRefusal(leadRun) ? 2 : 1 };
      }
      leadBrief = redactSecrets((leadRun.stdout || "").trim());
      console.log("LEAD SPLIT:\n" + leadBrief);
    }

    const forksDir = path.join(ticketOut, "forks");
    if (fs.existsSync(forksDir)) fs.renameSync(forksDir, path.join(ticketOut, "forks-previous-" + Date.now()));
    fs.mkdirSync(forksDir, { recursive: true });
    const useGit = isLive && fs.existsSync(path.join(repoRoot, ".git"));
    const baseSha = useGit ? spawnSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim() : null;

    // 2. Every fork starts from the same base in its own worktree.
    for (const g of group) {
      const f = { ...g, outDir: path.join(forksDir, g.id), wtName: null, workDir: null, allPass: false, workerOk: true, exitCode: 0, gateMs: 0, costUsd: 0, review: null, gates: [], diffText: "", diffStats: { added: 0, removed: 0, total: 0 }, failure: "" };
      fs.mkdirSync(f.outDir, { recursive: true });
      if (useGit) {
        f.wtName = ("sf-" + ticket.id + "-" + g.id + "-" + process.pid).replace(/[^a-zA-Z0-9_-]/g, "-");
        const createArgs = ["worktree", "create", f.wtName];
        if (opts.targetBranch) createArgs.push("--from", opts.targetBranch);
        const cr = spawnSync(noodleBin, createArgs, { cwd: repoRoot, encoding: "utf8" });
        if (cr.status !== 0) throw new Error("noodle worktree create failed: " + (cr.stderr || cr.stdout));
        f.workDir = path.join(repoRoot, ".worktrees", f.wtName);
        console.log("NOODLE WORKTREE CREATED: " + f.wtName + " (" + f.workDir + ")");
      } else {
        f.workDir = copyRepoIsolated(repoRoot);
      }
      forks.push(f);
    }

    const runFork = async (f) => {
      if (opts.mode === "reject-mutant") {
        const target = path.join(f.workDir, "app/src/features/counter/Counter.tsx");
        const orig = fs.readFileSync(target, "utf8");
        fs.writeFileSync(target, orig
          .replace('import { useState } from "react";', 'import { useState, useEffect } from "react";')
          .replace("const [count, setCount] = useState(0);", "const [count, setCount] = useState(0);\n  useEffect(() => {}, [count]);"));
      } else if (isLive) {
        const promptParts = [
          "Before editing, restate the goal and smallest change in 2 lines.",
          "Ticket " + ticket.id + ": " + ticket.outcome,
          "Lead brief:\n" + leadBrief,
          "Constraints:",
          ...(ticket.constraints || []).map((c) => "- " + c),
        ];
        if (Array.isArray(ticket.files) && ticket.files.length > 0) promptParts.push("Target files: " + ticket.files.join(", "));
        promptParts.push("You are attempt " + f.index + " of " + count + "." + (f.index > 1 ? " Use a different approach from the most obvious one." : ""));
        promptParts.push("When the ticket outcome intentionally changes existing behavior, update existing tests asserting the old behavior to assert the new contract, add regression tests that fail without the fix, and never skip or weaken unrelated assertions.");
        promptParts.push("Your isolated worktree is mounted at /work (parent .git metadata is intentionally outside the container, so do not run git commands — edit files directly in /work and exit).");
        promptParts.push("Implement the minimal clean change now and exit. The factory runs verification gates and records any video proof after you exit; do not install browsers or other tools.");
        refreshReservations(ledgerPath, group.map((g) => g.reservationId));
        const forkBudget = allowDispatch(ticket, opts, ticket.budgetUsd, true, count, count);
        if (forkBudget == null) {
          f.workerOk = false;
          f.failure = "BUDGET STOP";
          f.budgetStop = true;
          return;
        }
        const ar = await dispatchAgentAsync({
          role: "worker", cli: ticket.cli || "claude", model: ticket.model || "claude-haiku-5-5", workDir: f.workDir,
          prompt: promptParts.join("\n"), budgetUsd: forkBudget, name: ticket.id + "-" + f.id, ledger: ledgerPath,
          timeoutMs: ticket.timeoutMs || opts.workerTimeoutMs || 600000, reservation: f.reservationId,
          runBudgetUsd: opts.budgetUsd,
          rawLog: nextRawLogPath(f.outDir, "worker"),
        });
        fs.writeFileSync(path.join(f.outDir, "worker.log"), redactSecrets((ar.stdout || "") + "\n" + (ar.stderr || "")));
        f.exitCode = ar.status;
        if (ar.status !== 0) {
          f.workerOk = false;
          f.failure = "worker failed exit=" + ar.status + (ar.timedOut ? " (timeout)" : "");
          console.error("FORK " + f.id + " WORKER FAILED exit=" + ar.status);
        } else {
          console.log("PASS fork " + f.id + " worker finished");
        }
      }
      if (f.workerOk && useGit) {
        spawnSync("git", ["-C", f.workDir, "add", "-A"], { encoding: "utf8" });
        const st = spawnSync("git", ["-C", f.workDir, "status", "--porcelain"], { encoding: "utf8" });
        if ((st.stdout || "").trim()) {
          spawnSync("git", ["-C", f.workDir, "-c", "user.name=sf-factory", "-c", "user.email=sf-factory@localhost", "commit", "-q", "-m", "feat(noodle): apply ticket " + ticket.id + " " + f.id], { encoding: "utf8" });
        }
      }
      f.diffText = forkDiff(repoRoot, f.workDir, baseSha);
      if (isLive && f.workerOk && !f.diffText.trim()) {
        f.workerOk = false;
        f.failure = "Worker made no file changes in /work. Edit the target files directly without running git commands.";
        console.log("GATE [FAIL] empty-diff " + f.id + ": " + f.failure);
      }
      f.diffStats = countDiffStats(f.diffText);
      fs.writeFileSync(path.join(f.outDir, "worker.diff"), redactSecrets(f.diffText));
      if (f.workerOk) {
        // Deterministic gates without review: the blind reviewer later checks ranked forks in order.
        const t0 = Date.now();
        const code = await runGates({
          repo: repoRoot, worktree: f.workDir, baseSha, ticket: ticket.id, outDir: f.outDir,
          ticketOutcome: ticket.outcome, ticketConstraints: ticket.constraints || [],
          maxDiffLines: Number.isFinite(ticket.maxDiffLines) ? ticket.maxDiffLines : opts.maxDiffLines,
          review: false, reviewFile: null,
          gateTimeoutMs: ticket.gateTimeoutMs || opts.gateTimeoutMs,
          verify: (isLive || !fs.existsSync(path.join(repoRoot, "layers/4-codebase/check.sh"))) ? ticket.verify : null,
        });
        f.gateMs = Date.now() - t0;
        const res = JSON.parse(fs.readFileSync(path.join(f.outDir, ticket.id, "result.json"), "utf8"));
        f.gates = res.gates || [];
        f.allPass = code === 0;
        if (code !== 0) f.failure = res.failure || "gate failed";
      }
      f.costUsd = readLedger(ledgerPath)
        .filter((r) => r.fork === f.id && r.forkRun === f.runId)
        .reduce((sum, r) => sum + Number(r.estUsd || 0), 0);
    };

    const limit = opts.concurrencyExplicit ? Math.min(count, Math.max(1, Math.floor(opts.concurrency))) : count;
    let next = 0;
    await Promise.all(Array.from({ length: limit }, async () => {
      while (next < forks.length) await runFork(forks[next++]);
    }));

    // 3. Rank gate-passing forks; the blind reviewer checks them in ranked order.
    const ranked = forks.filter((f) => f.allPass).sort(compareForks);
    let winner = null;
    let reviewRound = 0;
    for (const f of ranked) {
      if (opts.review || opts.reviewFile) {
        if (reviewRound >= 2) break;
        reviewRound++;
        const rev = await reviewFork(ticket, f, opts, reviewRound, ledgerPath);
        f.gates = [...f.gates, { cmd: "blind-review", ok: rev.ok, code: rev.ok ? 0 : 1 }];
        f.review = rev.ok ? "PASS" : (rev.verdict || "FAIL");
        console.log("GATE [" + (rev.ok ? "PASS" : "FAIL") + "] blind-review " + f.id + ": " + (rev.ok ? "PASS" : rev.findings.join(" | ")));
        if (!rev.ok) { f.allPass = false; f.failure = "blind-review FAIL: " + rev.findings.join("; "); continue; }
      }
      winner = f;
      break;
    }

    const summary = {
      winner: winner ? winner.id : null,
      rule: "gates passed; smallest net diff; fastest verification; lowest cost; lowest fork number; blind review must pass when enabled",
      forks: forks.map((f) => {
        const info = {
          fork: f.id, status: f === winner ? "winner" : f.allPass ? "passed" : "failed",
          diffStats: f.diffStats, netDiff: f.diffStats.added - f.diffStats.removed,
          gateMs: Math.round(f.gateMs), costUsd: f.costUsd, review: f.review, gates: f.gates,
          ...(f.failure ? { failure: redactSecrets(String(f.failure)).slice(0, 600) } : {}),
        };
        fs.writeFileSync(path.join(f.outDir, "result.json"), JSON.stringify(info, null, 2) + "\n");
        return info;
      }),
    };
    fs.writeFileSync(path.join(forksDir, "selection.json"), JSON.stringify(summary, null, 2) + "\n");
    fs.mkdirSync(ticketOut, { recursive: true });
    const chosen = winner || ranked[0] || forks[0];
    fs.writeFileSync(path.join(ticketOut, "result.json"), JSON.stringify({
      ticketId: ticket.id, status: winner ? "done" : "rejected", diffStats: chosen.diffStats, gates: chosen.gates,
      ...(winner ? {} : { failure: "all " + count + " forks failed; " + forks.map((f) => f.id + ": " + String(f.failure || "failed").split("\n")[0]).join("; ") }),
      forks: summary, verifiedAt: new Date().toISOString(),
    }, null, 2) + "\n");
    if (fs.existsSync(path.join(chosen.outDir, "worker.diff"))) fs.copyFileSync(path.join(chosen.outDir, "worker.diff"), path.join(ticketOut, "worker.diff"));

    if (!winner) {
      if (forks.some((f) => f.budgetStop || f.review === "BUDGET_STOP")) {
        console.error("LEAD STATUS: BUDGET STOP ticket " + ticket.id);
        return { status: "budget_stop", exitCode: 2 };
      }
      const onlyEscalated = ranked.length > 0 && ranked.every((f) => f.review === "SCOPE_ESCALATION");
      const parkReason = onlyEscalated ? "scope_escalation" : "gate_failed";
      parkTicket(outRoot, ticket, { reason: parkReason, diffText: redactSecrets(chosen.diffText), diffStats: chosen.diffStats, failedGate: onlyEscalated ? String(chosen.failure || "scope escalation") : ("all " + count + " forks failed") });
      console.error("LEAD STATUS: " + (onlyEscalated ? "SCOPE_ESCALATION" : "REJECTED") + " ticket " + ticket.id + " (parked)");
      return { status: onlyEscalated ? "scope_escalation" : "rejected", exitCode: 1 };
    }
    console.log("FORK WINNER: " + winner.id + " (net diff " + (winner.diffStats.added - winner.diffStats.removed) + ", gates " + Math.round(winner.gateMs) + "ms, cost $" + winner.costUsd.toFixed(4) + ")");

    // 4. Only the winner is merged, through the gated bin/noodle worktree merge.
    if (useGit && winner.wtName) {
      if (opts.branchPrefix && opts.apply) {
        const branch = sanitizeBranchName(opts.branchPrefix, ticket.id);
        const tip = spawnSync("git", ["-C", winner.workDir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
        if (tip !== baseSha) {
          const br = spawnSync("git", ["-C", repoRoot, "branch", "-f", branch, tip], { encoding: "utf8" });
          if (br.status !== 0) throw new Error("branch-per-ticket failed: " + (br.stderr || br.stdout));
        }
        console.log("BRANCH COMMIT: " + branch + " @ " + (tip !== baseSha ? tip : "no-changes"));
      } else {
        const mergeTarget = resolveMergeTargetBranch(repoRoot, opts.targetBranch);
        const mergeArgs = ["worktree", "merge", winner.wtName];
        if (mergeTarget) mergeArgs.push("--into", mergeTarget);
        const mr = spawnSync(noodleBin, mergeArgs, { cwd: repoRoot, encoding: "utf8", env: buildMergeGateEnv(ticket, opts) });
        if (mr.status !== 0) throw new Error("noodle worktree merge failed: " + (mr.stderr || mr.stdout));
        console.log("NOODLE WORKTREE MERGED: " + winner.wtName + (opts.targetBranch ? " -> " + opts.targetBranch : ""));
        winner.wtName = null;
      }
    } else if (opts.apply && winner.workDir) {
      for (const entry of fs.readdirSync(winner.workDir)) {
        if (["node_modules", "evidence", "secrets", ".git", "bin", ".noodle", ".worktrees"].includes(entry)) continue;
        fs.rmSync(path.join(repoRoot, entry), { recursive: true, force: true });
        fs.cpSync(path.join(winner.workDir, entry), path.join(repoRoot, entry), { recursive: true });
      }
      console.log("FORK WINNER APPLIED: " + winner.id);
    }
    console.log("LEAD STATUS: DONE ticket " + ticket.id + " (fork " + winner.id + " passed all gates)");
    return { status: "done", exitCode: 0 };
  } finally {
    for (const f of forks) {
      if (f.wtName) spawnSync(noodleBin, ["worktree", "cleanup", f.wtName, "--force"], { cwd: repoRoot, encoding: "utf8" });
      else if (f.workDir && !f.wtName && !f.workDir.startsWith(repoRoot + path.sep)) fs.rmSync(f.workDir, { recursive: true, force: true });
    }
    for (const g of group) releaseReservation(ledgerPath, g.reservationId);
  }
}

function queueStatePath(outDir) {
  return path.join(path.resolve(outDir), "queue-state.json");
}

function loadQueueState(outDir) {
  const p = queueStatePath(outDir);
  if (!fs.existsSync(p)) return { completed: [], appliedAnswers: {} };
  try {
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    const completed = Array.isArray(data.completed) ? data.completed.filter((x) => typeof x === "string") : [];
    const appliedAnswers = (data.appliedAnswers && typeof data.appliedAnswers === "object" && !Array.isArray(data.appliedAnswers))
      ? { ...data.appliedAnswers }
      : {};
    return { completed, appliedAnswers };
  } catch {
    return { completed: [], appliedAnswers: {} };
  }
}

function saveQueueState(outDir, completed, appliedAnswers = {}) {
  const dir = path.resolve(outDir);
  fs.mkdirSync(dir, { recursive: true });
  const p = queueStatePath(dir);
  const tmp = p + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify({
    completed: Array.from(new Set(completed)),
    appliedAnswers,
    updatedAt: new Date().toISOString(),
  }, null, 2) + "\n");
  fs.renameSync(tmp, p);
}

function replanTicketPrompt(ticket, answer, parkedNotes, errors, previous) {
  const lines = [
    "You are the Lead agent. You NEVER write code and you cannot write files.",
    "The owner answered a scope or planning question for an existing ticket. Inspect the repository read-only to find the exact files, callers, and tests affected by the owner's decision, then output the updated ticket JSON.",
    "Output ONLY one JSON object, no prose, no code fence.",
    "Rules:",
    "- Keep the exact same id (" + JSON.stringify(ticket.id) + ").",
    "- Update outcome, files, constraints, verify, acceptance, and budgetUsd as needed to reflect the owner's decision.",
    "- Keep constraints and verify as non-empty arrays, and budgetUsd as a positive number within the remaining budget cap.",
    "- Preserve all existing verify commands from the original ticket (you may add new verify commands, never remove existing ones).",
    "- Gate containers mount only /work without parent .git metadata, so never use --changed, --onlyChanged, or --changedSince in verify commands; run the explicit test command or suite.",
    "- Do not weaken unrelated assertions or loosen security/privacy constraints.",
    "Original ticket:",
    JSON.stringify(ticket, null, 2),
    "Owner decision:",
    redactSecrets(answer.decision),
  ];
  if (parkedNotes) {
    lines.push("Previous parked notes / failure context:", parkedNotes.slice(0, 4000));
  }
  if (errors && errors.length > 0) {
    lines.push("Your previous re-planned ticket was rejected by the deterministic validator. Fix every error and output the full corrected ticket JSON:");
    lines.push(...errors.map((e) => "- " + e));
    if (previous) lines.push("Previous output:", JSON.stringify(previous));
  }
  return lines.join("\n");
}

function replanTicketWithAnswer(ticket, answer, opts, repoRoot, outRoot, appliedAnswers, completedOrder, queueTickets) {
  const knownIds = new Set(queueTickets.map((x) => x.id));
  const answerHash = hashDecision(answer.decision + "::" + JSON.stringify(ticket));
  const replanDir = path.join(outRoot, "replanned");
  const replanPath = path.join(replanDir, ticket.id + ".json");
  if (appliedAnswers[ticket.id] === answerHash && fs.existsSync(replanPath)) {
    const saved = JSON.parse(fs.readFileSync(replanPath, "utf8"));
    const curSummary = summarizeLedger(path.resolve(opts.ledger), opts.budgetUsd);
    const curRemaining = (curSummary.status === "cost_unknown" ? 0 : Math.max(0, curSummary.budgetUsd - curSummary.totalUsd));
    const check = validateReplannedTicket(saved, ticket, { remainingUsd: curRemaining, forks: saved.forks || opts.forks, knownIds, queueTickets });
    if (check.ok) {
      console.log("REPLAN SKIP: " + ticket.id + " answer already applied (reusing " + replanPath + ")");
      return { ok: true, ticket: saved, reused: true };
    }
  }

  const notesPath = path.join(outRoot, "parked", ticket.id, "NOTES.md");
  const parkedNotes = fs.existsSync(notesPath) ? redactSecrets(fs.readFileSync(notesPath, "utf8")) : "";

  let candidate = null;
  let verdict = null;
  let errors = [];
  let previous = null;
  const maxRounds = opts.replanFile ? 1 : (1 + opts.planRounds);
  for (let round = 1; round <= maxRounds; round++) {
    const summary = summarizeLedger(path.resolve(opts.ledger), opts.budgetUsd);
    const remainingUsd = (summary.status === "cost_unknown" ? 0 : Math.max(0, summary.budgetUsd - summary.totalUsd));
    let raw = "";
    if (opts.replanFile) {
      const rp = path.resolve(opts.replanFile);
      const target = fs.existsSync(rp) && fs.statSync(rp).isDirectory() ? path.join(rp, ticket.id + ".json") : rp;
      raw = fs.readFileSync(target, "utf8");
    } else {
      if (remainingUsd <= 0) {
        verdict = { ok: false, errors: ["BUDGET STOP: no remaining budget for lead replan ($0.00 left)"] };
        break;
      }
      const replanBudget = allowDispatch(ticket, opts, Math.min(1.5, remainingUsd));
      if (replanBudget == null) {
        verdict = { ok: false, errors: ["BUDGET STOP before replan"] };
        break;
      }
      const leadRun = dispatchAgent({
        role: "lead",
        cli: opts.acceptCli,
        model: opts.acceptModel,
        workDir: repoRoot,
        prompt: replanTicketPrompt(ticket, answer, parkedNotes, errors, previous),
        budgetUsd: replanBudget,
        name: "replan-" + ticket.id,
        ledger: opts.ledger,
        timeoutMs: 660000,
        runBudgetUsd: opts.budgetUsd,
      });
      fs.mkdirSync(outRoot, { recursive: true });
      fs.writeFileSync(path.join(outRoot, "replan-" + ticket.id + "-r" + round + ".log"), redactSecrets((leadRun.stdout || "") + "\n" + (leadRun.stderr || "")));
      if (leadRun.status !== 0) {
        errors = ["lead exited " + leadRun.status];
        console.log("REPLAN ROUND " + round + " (" + ticket.id + "): lead failed (exit " + leadRun.status + ")");
        if (leadRun.status === 2) { verdict = { ok: false, errors }; break; }
        continue;
      }
      raw = leadRun.stdout;
    }
    try {
      candidate = parseSingleTicket(raw);
      const postSummary = summarizeLedger(path.resolve(opts.ledger), opts.budgetUsd);
      const postRemainingUsd = (postSummary.status === "cost_unknown" ? 0 : Math.max(0, postSummary.budgetUsd - postSummary.totalUsd));
      verdict = validateReplannedTicket(candidate, ticket, { remainingUsd: postRemainingUsd, forks: candidate.forks || opts.forks, knownIds, queueTickets });
    } catch (err) {
      candidate = null;
      verdict = { ok: false, errors: ["replan is not valid JSON: " + err.message] };
    }
    console.log("REPLAN ROUND " + round + " (" + ticket.id + "): " + (verdict.ok ? "VALID" : "INVALID errors=" + verdict.errors.length));
    for (const e of verdict.errors) console.log("  ERROR " + e);
    if (verdict.ok) break;
    errors = verdict.errors;
    previous = candidate;
  }

  if (!verdict || !verdict.ok || !candidate) {
    const msg = verdict ? verdict.errors.join("; ") : "lead failed";
    console.error("REPLAN REFUSED: " + ticket.id + " (" + msg + ")");
    return { ok: false, errors: verdict ? verdict.errors : ["lead failed"] };
  }

  fs.mkdirSync(replanDir, { recursive: true });
  const tmp = replanPath + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(candidate, null, 2) + "\n");
  fs.renameSync(tmp, replanPath);
  appliedAnswers[ticket.id] = answerHash;
  saveQueueState(outRoot, completedOrder, appliedAnswers);
  console.log("REPLAN APPLIED: " + ticket.id + " -> " + replanPath + " (budgetUsd=$" + candidate.budgetUsd + ")");
  return { ok: true, ticket: candidate, reused: false };
}
async function runQueue(opts) {
  const queueDir = path.resolve(opts.queue);
  const files = fs.readdirSync(queueDir).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) throw new Error("No ticket JSON files found in " + queueDir);
  const tickets = files.map((f) => validateTicket(JSON.parse(fs.readFileSync(path.join(queueDir, f), "utf8"))));

  const done = new Set();
  const failed = new Set();
  const parked = new Set();
  const blockedSet = new Set();
  const escalated = new Set();
  const order = [];
  const outRoot = path.resolve(opts.outDir);
  const repoRoot = path.resolve(opts.repo);
  const queueState = opts.resume ? loadQueueState(outRoot) : { completed: [], appliedAnswers: {} };
  const appliedAnswers = queueState.appliedAnswers;
  if (opts.resume) {
    const validIds = new Set(tickets.map((t) => t.id));
    const prev = queueState.completed.filter((id) => validIds.has(id));
    for (const id of prev) { done.add(id); order.push(id); }
    if (prev.length > 0) console.log("RESUME: skipping already-completed tickets: " + prev.join(","));
  }
  const answersPath = opts.answersFile ? path.resolve(opts.answersFile) : ownerAnswersPath(outRoot);
  if (opts.answersFile && !fs.existsSync(answersPath)) {
    throw new Error("--answers file not found: " + answersPath);
  }
  const ownerAnswers = loadOwnerAnswers(answersPath);
  if (ownerAnswers.size > 0) {
    for (let i = 0; i < tickets.length; i++) {
      const t = tickets[i];
      if (done.has(t.id)) continue;
      const ans = ownerAnswers.get(t.id);
      if (!ans) continue;
      const rep = replanTicketWithAnswer(t, ans, opts, repoRoot, outRoot, appliedAnswers, order, tickets);
      if (!rep.ok) {
        if ((rep.errors || []).some((e) => String(e).includes("BUDGET STOP"))) {
          parkTicket(outRoot, t, { reason: "budget", failedGate: "budget cap refused this ticket" });
        }
        failed.add(t.id);
      } else {
        tickets[i] = rep.ticket;
      }
    }
  }
  const deadlineMs = parseStopDeadline({ stopAt: opts.stopAt, maxMinutes: opts.maxMinutes });

  while (done.size + failed.size + parked.size + blockedSet.size < tickets.length) {
    if (isPastDeadline(deadlineMs)) {
      const remaining = tickets.filter((t) => !done.has(t.id) && !failed.has(t.id) && !parked.has(t.id) && !blockedSet.has(t.id));
      for (const t of remaining) {
        parkTicket(path.resolve(opts.outDir), t, { reason: "stop_at", failedGate: "shift cutoff reached before dispatch" });
        parked.add(t.id);
      }
      console.log("SHIFT STOP: deadline reached, parked=" + Array.from(parked).join(","));
      break;
    }
    const ready = tickets.filter((t) =>
      !done.has(t.id) && !failed.has(t.id) && !parked.has(t.id) && !blockedSet.has(t.id) &&
      (t.dependsOn || []).every((dep) => done.has(dep)),
    );
    if (ready.length === 0) {
      const blocked = tickets.filter((t) => !done.has(t.id) && !failed.has(t.id) && !parked.has(t.id));
      const byId = new Map(tickets.map((t) => [t.id, t]));
      const hasUnmetFailedDep = (id, seen = new Set()) => {
        if (seen.has(id)) return false;
        seen.add(id);
        const t = byId.get(id);
        for (const dep of (t && t.dependsOn) || []) {
          if (failed.has(dep) || parked.has(dep) || hasUnmetFailedDep(dep, seen)) return true;
        }
        return false;
      };
      const cycleTickets = blocked.filter((t) => !hasUnmetFailedDep(t.id));
      if (cycleTickets.length > 0) throw new Error("Queue deadlock: " + cycleTickets.map((t) => t.id).join(", "));
      for (const t of blocked) {
        parkTicket(path.resolve(opts.outDir), t, { reason: "dependency_failed", failedGate: "blocked by failed or parked dependency" });
        blockedSet.add(t.id);
      }
      break;
    }
    const t = ready[0];
    const res = await runSingleTicket(t, opts);
    if (res.status === "done") { done.add(t.id); order.push(t.id); saveQueueState(outRoot, order, appliedAnswers); fs.rmSync(path.join(outRoot, "parked", t.id), { recursive: true, force: true }); }
    else if (res.status === "scope_escalation") { parked.add(t.id); escalated.add(t.id); }
    else if (res.status === "budget_blocked" || res.status === "budget_stop") {
      parkTicket(outRoot, t, { reason: "budget", failedGate: "budget cap refused this ticket" });
      failed.add(t.id);
    }
    else { failed.add(t.id); }
  }

  fs.mkdirSync(outRoot, { recursive: true });
  const summary = { total: tickets.length, done: order, failed: Array.from(failed), parked: Array.from(parked), blocked: Array.from(blockedSet) };
  fs.writeFileSync(path.join(outRoot, "queue-summary.json"), JSON.stringify(summary, null, 2) + "\n");
  buildDigest({ outDir: outRoot, ledgerPath: opts.ledger });
  console.log("QUEUE SUMMARY: done=" + order.join(",") + " failed=" + Array.from(failed).join(",") + " parked=" + Array.from(parked).join(","));
  return (failed.size === 0 && escalated.size === 0) ? 0 : 1;
}

function runPlanFile(opts) {
  const outRoot = path.resolve(opts.outDir);
  fs.mkdirSync(outRoot, { recursive: true });
  const raw = fs.readFileSync(path.resolve(opts.planFile), "utf8");
  const checklist = opts.acceptanceChecklist
    ? parseChecklist(fs.readFileSync(path.resolve(opts.acceptanceChecklist), "utf8"))
    : [];
  const summary = summarizeLedger(opts.ledger, opts.budgetUsd);
  const remainingUsd = (summary.status === "cost_unknown" ? 0 : Math.max(0, summary.budgetUsd - summary.totalUsd));
  const parsed = parsePlan(raw);
  const check = validatePlan(parsed, { remainingUsd, checklist, forks: opts.forks });
  if (!check.ok) {
    console.error("PLAN REFUSED: no valid plan (" + check.errors.join("; ") + ")");
    return 1;
  }
  const planDir = path.join(outRoot, "plan");
  fs.mkdirSync(planDir, { recursive: true });
  for (const t of parsed) {
    fs.writeFileSync(path.join(planDir, t.id + ".json"), JSON.stringify(t, null, 2) + "\n");
  }
  console.log("PLAN: VALID tickets=" + parsed.length + " budget=$" + (check.budgetUsd ?? check.totalBudgetUsd ?? 0) + " coverage=" + (Array.isArray(checklist) ? checklist.length : (checklist.items || []).length) + "/" + (Array.isArray(checklist) ? checklist.length : (checklist.items || []).length));
  return 0;
}

function acquireOutLock(outDir) {
  const dir = path.resolve(outDir);
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, ".orchestrate.lock");
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      fs.closeSync(fd);
      return () => { try { fs.rmSync(lockPath, { force: true }); } catch {} };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let alive = false;
      try {
        const rec = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        if (rec && Number.isInteger(rec.pid)) {
          try { process.kill(rec.pid, 0); alive = true; } catch {}
        }
      } catch {}
      if (alive) {
        throw new Error("Another orchestrator is already running for outDir: " + dir);
      }
      fs.rmSync(lockPath, { force: true });
    }
  }
  throw new Error("Could not acquire orchestrator lock: " + lockPath);
}

// ---- Lead planning phase (restored from orchestrate.mjs): the read-only lead
// writes the ticket DAG from SPEC, the validator checks it, invalid plans go
// back to the lead (at most planRounds replans), then PLAN REFUSED. ----

function acceptanceLeadPrompt(specName) {
  return [
    "You are the Lead agent. You NEVER write code.",
    "Read " + specName + " in the repository root and derive a machine-checkable acceptance checklist of the deliverables it requires.",
    "Cover every required deliverable: files (Containerfile, compose, README), every service that must exist in compose.yaml (for example a bot service), required screens or routes, bot commands, and required runtime features.",
    "Output ONLY one JSON object, no prose, no code fence:",
    '{"items":[{"id":"short-id","kind":"file","path":"Containerfile"},{"id":"compose-bot","kind":"compose-service","service":"bot","commandIncludes":"bot/"},{"id":"bot-start","kind":"source-includes","path":"bot","text":"/start"}]}',
    "kinds: file {path}; compose-service {service, optional file, optional commandIncludes: text that must appear in that service block}; source-includes {path: file or directory, text}.",
    "Use 5 to 60 items. Each id unique. Only list deliverables the spec actually requires.",
  ].join("\n");
}

function planLeadPrompt(checklist, errors, previous) {
  const lines = [
    "You are the Lead agent. You NEVER write code and you cannot write files.",
    "Read SPEC.md (if present), AGENTS.md, and list the design assets under spec/ in this repository.",
    "Split the whole spec into a DAG of worker tickets. Output ONLY one JSON object, no prose, no code fence:",
    '{"tickets":[{"id":"001-scaffold","outcome":"...","constraints":["..."],"verify":["sh /sf-factory/layers/4-codebase/check.sh"],"budgetUsd":2,"dependsOn":[],"covers":["compose-bot"],"cli":"claude","model":"claude-sonnet-5-5","leadCli":"claude","leadModel":"claude-sonnet-5-5"}]}',
    "Rules: ids are unique slugs like 001-name; dependsOn lists ticket ids that must finish first; the DAG must be acyclic.",
    "Each ticket needs a non-empty constraints array, a non-empty verify array of shell commands run inside the gate container (the factory is mounted at /sf-factory, the repo at /work), and a positive budgetUsd.",
    "Gate containers mount only /work without parent .git metadata, so never use --changed, --onlyChanged, or --changedSince in verify commands.",
    "covers lists the ids of acceptance checklist items that the ticket delivers. EVERY checklist item below must be covered by at least one ticket (in covers, outcome, constraints or verify).",
    "When a ticket outcome intentionally changes existing behavior, list existing test files asserting the old behavior in files and note that they must be updated to assert the new contract without weakening unrelated assertions.",
    "The last ticket must verify the whole product end to end. Keep the total budgetUsd small and realistic.",
    "Acceptance checklist:",
    JSON.stringify(checklist.items),
  ];
  if (errors && errors.length > 0) {
    lines.push("Your previous plan was rejected by the deterministic validator. Fix every error and output the full corrected plan:");
    lines.push(...errors.map((e) => "- " + e));
    lines.push("Previous plan:", JSON.stringify({ tickets: previous }));
  }
  return lines.join("\n");
}

async function deriveChecklist(opts, repoRoot, outDir) {
  const checklistPath = path.join(outDir, "acceptance.json");
  if (opts.acceptanceChecklist) {
    fs.copyFileSync(path.resolve(opts.acceptanceChecklist), checklistPath);
    parseChecklist(fs.readFileSync(checklistPath, "utf8"));
    console.log("ACCEPTANCE CHECKLIST: reused " + opts.acceptanceChecklist);
    return checklistPath;
  }
  if (opts.resume && fs.existsSync(checklistPath)) {
    parseChecklist(fs.readFileSync(checklistPath, "utf8"));
    console.log("ACCEPTANCE CHECKLIST: reused " + checklistPath);
    return checklistPath;
  }
  const specName = fs.existsSync(path.join(repoRoot, "SPEC.md")) ? "SPEC.md" : (fs.existsSync(path.join(repoRoot, "AGENTS.md")) ? "AGENTS.md" : null);
  if (!specName) throw new Error("acceptance: no SPEC.md or AGENTS.md in " + repoRoot + " and no --acceptance-checklist");
  const leadRun = dispatchAgent({
    role: "lead", cli: opts.acceptCli, model: opts.acceptModel, workDir: repoRoot,
    prompt: acceptanceLeadPrompt(specName), budgetUsd: 0.5, name: "accept-lead", ledger: opts.ledger, timeoutMs: 300000,
  });
  fs.writeFileSync(path.join(outDir, "acceptance-lead.log"), redactSecrets((leadRun.stdout || "") + "\n" + (leadRun.stderr || "")));
  if (leadRun.status !== 0) throw new Error("acceptance: lead failed to derive checklist (exit " + leadRun.status + ")");
  const checklist = parseChecklist(leadRun.stdout);
  fs.writeFileSync(checklistPath, JSON.stringify(checklist, null, 2) + "\n");
  console.log("ACCEPTANCE CHECKLIST: lead derived " + checklist.items.length + " items from " + specName);
  return checklistPath;
}

function writePlanTickets(dir, tickets) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) if (f.endsWith(".json")) fs.rmSync(path.join(dir, f));
  tickets.forEach((t, i) => {
    const name = String(i + 1).padStart(3, "0") + "-" + t.id.replace(/^[0-9]+-/, "") + ".json";
    fs.writeFileSync(path.join(dir, name), JSON.stringify(t, null, 2) + "\n");
  });
}

async function runPlanPhase(opts) {
  const repoRoot = path.resolve(opts.repo);
  const outDir = path.resolve(opts.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const checklistPath = await deriveChecklist({ ...opts, resume: true }, repoRoot, outDir);
  const checklist = parseChecklist(fs.readFileSync(checklistPath, "utf8"));
  const summary = summarizeLedger(path.resolve(opts.ledger), opts.budgetUsd);
  const remainingUsd = (summary.status === "cost_unknown" ? 0 : Math.max(0, summary.budgetUsd - summary.totalUsd));
  console.log("PLAN BUDGET: remaining $" + remainingUsd.toFixed(2) + " of $" + summary.budgetUsd);

  const planPath = path.join(outDir, "plan.json");
  let tickets = null;
  let verdict = null;
  if (opts.planFile) {
    tickets = parsePlan(fs.readFileSync(path.resolve(opts.planFile), "utf8"));
    verdict = validatePlan(tickets, { checklist, remainingUsd, forks: opts.forks });
    console.log("PLAN SOURCE: file " + opts.planFile);
  } else if (opts.resume && fs.existsSync(planPath)) {
    tickets = parsePlan(fs.readFileSync(planPath, "utf8"));
    verdict = validatePlan(tickets, { checklist, remainingUsd, forks: opts.forks });
    console.log("PLAN SOURCE: resumed " + planPath);
  } else {
    let errors = [];
    let previous = null;
    const maxRounds = 1 + opts.planRounds;
    for (let round = 1; round <= maxRounds; round++) {
      const leadRun = dispatchAgent({
        role: "lead", cli: opts.acceptCli, model: opts.acceptModel, workDir: repoRoot,
        prompt: planLeadPrompt(checklist, errors, previous), budgetUsd: 1.5, name: "plan-lead", ledger: opts.ledger, timeoutMs: 660000,
      });
      fs.writeFileSync(path.join(outDir, "plan-lead-r" + round + ".log"), redactSecrets((leadRun.stdout || "") + "\n" + (leadRun.stderr || "")));
      if (leadRun.status !== 0) {
        errors = ["lead exited " + leadRun.status];
        console.log("PLAN ROUND " + round + ": lead failed (exit " + leadRun.status + ")");
        if (leadRun.status === 2) break;
        continue;
      }
      try {
        tickets = parsePlan(leadRun.stdout);
        verdict = validatePlan(tickets, { checklist, remainingUsd, forks: opts.forks });
      } catch (err) {
        tickets = null;
        verdict = { ok: false, errors: ["plan is not valid JSON: " + err.message], coverage: {}, budgetSum: 0 };
      }
      console.log("PLAN ROUND " + round + ": " + (verdict.ok ? "VALID" : "INVALID errors=" + verdict.errors.length));
      for (const e of verdict.errors) console.log("  ERROR " + e);
      if (verdict.ok) break;
      errors = verdict.errors;
      previous = tickets;
    }
  }
  if (!verdict || !verdict.ok) {
    console.error("PLAN REFUSED: no valid plan" + (verdict ? " (" + verdict.errors.join("; ") + ")" : ""));
    return { code: 1, queueDir: null };
  }
  fs.writeFileSync(planPath, JSON.stringify({ tickets }, null, 2) + "\n");
  const queueDir = path.join(outDir, "plan");
  writePlanTickets(queueDir, tickets);
  if (opts.planDir) {
    const target = path.resolve(repoRoot, opts.planDir);
    writePlanTickets(target, tickets);
    if (opts.commit && fs.existsSync(path.join(repoRoot, ".git"))) {
      spawnSync("git", ["-C", repoRoot, "add", "-A", opts.planDir], { encoding: "utf8" });
      const st = spawnSync("git", ["-C", repoRoot, "status", "--porcelain", "--", opts.planDir], { encoding: "utf8" });
      if (st.stdout && st.stdout.trim()) {
        spawnSync("git", ["-C", repoRoot, "commit", "-m", "chore(factory): lead plan tickets"], { encoding: "utf8" });
        console.log("COMMITTED lead plan to " + opts.planDir);
      }
    }
  }
  for (const t of tickets) console.log("  TICKET " + t.id + " dependsOn=[" + (t.dependsOn || []).join(",") + "] budget=$" + t.budgetUsd);
  const covered = Object.values(verdict.coverage || {}).filter((h) => h.length > 0).length;
  for (const [id, hit] of Object.entries(verdict.coverage || {})) console.log("  COVER " + id + " <- " + hit.join(","));
  console.log("PLAN: VALID tickets=" + tickets.length + " budget=$" + verdict.budgetSum + " coverage=" + covered + "/" + checklist.items.length);
  console.log("PLAN WRITTEN: " + queueDir);
  return { code: 0, queueDir };
}

// ---- Spec acceptance follow-up rounds (restored from orchestrate.mjs) ----

// Post-queue acceptance runs on the host, outside the gate. A "command" item gets the
// same container as the gate: target npm ci, target Playwright cache, gate timeout.
function runAcceptanceCheck(repo, checklistPath, opts) {
  const checklist = parseChecklist(fs.readFileSync(checklistPath, "utf8"));
  const external = path.resolve(repo) !== FACTORY_DIR;
  const outDir = path.resolve(opts.outDir);
  const gateTimeoutMs = resolveGateTimeoutMs(opts.gateTimeoutMs);
  let playwrightCacheDir = null;
  // Keep the full output of every command of this acceptance check under
  // <out>/acceptance/attempt-N/, one dir per check, like the gate step logs.
  const acceptanceOut = path.join(outDir, "acceptance");
  const attemptDir = path.join(acceptanceOut, "attempt-" + nextAttemptNumber(acceptanceOut));
  const logged = [];
  const logRun = (run, label) => {
    logged.push(run);
    writeGateStepLog(attemptDir, { ...run, cmd: label }, logged.length - 1);
    return run;
  };
  if (external && checklist.items.some((it) => it.kind === "command")) {
    const depRes = ensureTargetDeps(repo, repo, outDir, "acceptance", { timeoutMs: gateTimeoutMs });
    if (!depRes.skipped) logRun(depRes, "target-npm-ci");
    const pwRes = ensureTargetBrowsers(repo, repo, outDir, "acceptance", { timeoutMs: gateTimeoutMs });
    if (!pwRes.skipped) logRun(pwRes, "target-playwright-install");
    playwrightCacheDir = pwRes.playwrightCacheDir || null;
  }
  let accIdx = 0;
  const results = checkAcceptance(repo, checklist, {
    timeoutMs: gateTimeoutMs,
    runCommand: (cmd, timeoutMs) => logRun(runGateContainer(repo, outDir, cmd, "acc" + (++accIdx), "acceptance", { external, playwrightCacheDir, timeoutMs }), "acceptance: " + cmd),
  });
  for (const r of results) {
    console.log("  " + (r.ok ? "PASS " : "FAIL ") + r.id + " [" + r.kind + "]" + (r.ok ? "" : ": " + r.reason));
  }
  const failed = results.filter((r) => !r.ok);
  console.log(failed.length === 0
    ? "ACCEPTANCE: PASS " + results.length + "/" + results.length
    : "ACCEPTANCE: FAIL " + failed.length + "/" + results.length + " missing: " + failed.map((r) => r.id).join(", "));
  return { results, failed, total: results.length };
}

function buildFollowupTicket(round, failed, checklistPath, queueTickets) {
  const last = queueTickets[queueTickets.length - 1] || {};
  const verify = [
    "sh /sf-factory/layers/4-codebase/check.sh",
    "sh /sf-factory/layers/5-cleanup/check.sh",
  ];
  for (const t of queueTickets) for (const v of t.verify || []) {
    if (/node --test/.test(v) && !verify.includes(v)) verify.push(v);
    if (/verify-e2e/.test(v) && !verify.includes(v)) verify.push(v);
  }
  verify.push("node /sf-factory/layers/2-agents/acceptance.mjs --repo /work --checklist /sf-evidence/acceptance.json");
  return {
    id: "followup-acceptance-" + round,
    outcome: "Spec acceptance failed. Implement every missing deliverable below so the acceptance check passes, without breaking existing behavior:\n"
      + failed.map((f) => "- " + f.id + " [" + f.kind + "]: " + f.reason).join("\n")
      + "\nThe checklist is " + checklistPath + ". Read SPEC.md for the intended behavior of each deliverable.",
    constraints: [
      "Read SPEC.md and AGENTS.md first; implement only what the missing acceptance items require.",
      "Keep all existing gates, tests and screens passing.",
      "Never print, log or commit secrets or tokens.",
    ],
    verify,
    leadCli: last.leadCli || "claude",
    leadModel: last.leadModel || "claude-sonnet-5-5",
    cli: last.cli || "claude",
    model: last.model || "claude-sonnet-5-5",
    budgetUsd: 4,
    timeoutMs: 420000,
    gateTimeoutMs: 300000,
  };
}

// With --branch-prefix the verified commits live on <prefix><id> and the base branch
// stays untouched, so acceptance must read that ticket branch, not the base checkout.
function acceptanceTarget(opts, repoRoot, queueTickets) {
  const unchanged = { dir: repoRoot, label: null, cleanup() {} };
  if (!opts.branchPrefix || !opts.apply || queueTickets.length !== 1) return unchanged;
  const branch = sanitizeBranchName(opts.branchPrefix, queueTickets[0].id);
  if (spawnSync("git", ["-C", repoRoot, "rev-parse", "--verify", "-q", "refs/heads/" + branch]).status !== 0) return unchanged;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-acceptance-"));
  const add = spawnSync("git", ["-C", repoRoot, "worktree", "add", "--detach", dir, branch], { encoding: "utf8" });
  if (add.status !== 0) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error("acceptance: cannot check out " + branch + ": " + (add.stderr || add.stdout));
  }
  return {
    dir,
    label: branch,
    cleanup() {
      spawnSync("git", ["-C", repoRoot, "worktree", "remove", "--force", dir], { encoding: "utf8" });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function runAcceptancePhase(opts, queueTickets, queueCode) {
  const repoRoot = path.resolve(opts.repo);
  const target = acceptanceTarget(opts, repoRoot, queueTickets);
  try {
    return await runAcceptanceOn(opts, queueTickets, queueCode, target.dir, target.label);
  } finally {
    target.cleanup();
  }
}

async function runAcceptanceOn(opts, queueTickets, queueCode, repoRoot, branchLabel) {
  const outDir = path.resolve(opts.outDir);
  const checklistPath = await deriveChecklist(opts, repoRoot, outDir);
  if (branchLabel) console.log("ACCEPTANCE REPO: ticket branch " + branchLabel);
  console.log("ACCEPTANCE CHECK (before follow-up):");
  let acc = runAcceptanceCheck(repoRoot, checklistPath, opts);
  const followups = [];
  let round = 0;
  const canApply = opts.apply || opts.mode === "demo" || opts.mode === "run";
  while (acc.failed.length > 0 && queueCode === 0 && canApply && round < opts.acceptanceRounds) {
    round++;
    const ticket = buildFollowupTicket(round, acc.failed, checklistPath, queueTickets);
    const ticketPath = path.join(outDir, ticket.id + ".json");
    fs.writeFileSync(ticketPath, JSON.stringify(ticket, null, 2) + "\n");
    console.log("ACCEPTANCE FOLLOW-UP ticket " + ticket.id + " written: " + ticketPath);
    const res = await runSingleTicket(ticket, opts);
    followups.push({ id: ticket.id, status: res.status });
    if (res.status !== "done") break;
    console.log("ACCEPTANCE CHECK (after " + ticket.id + "):");
    acc = runAcceptanceCheck(repoRoot, checklistPath, opts);
  }
  const ok = queueCode === 0 && acc.failed.length === 0;
  const summary = {
    acceptance: acc.failed.length === 0 ? "pass" : "fail",
    passed: acc.total - acc.failed.length,
    total: acc.total,
    missing: acc.failed.map((f) => ({ id: f.id, reason: f.reason })),
    followups,
    queueExitCode: queueCode,
  };
  fs.writeFileSync(path.join(outDir, "acceptance-summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(ok ? "RUN STATUS: DONE (queue + spec acceptance passed)" : "RUN STATUS: NOT DONE (spec acceptance or queue failed)");
  return ok ? 0 : 1;
}

async function main() {
  const opts = parseArgs(process.argv);
  const releaseLock = acquireOutLock(opts.outDir);
  try {
    await runMain(opts);
  } finally {
    releaseLock();
  }
}

async function runMain(opts) {
  markLedgerRun(opts.ledger, opts.resume);
  const autoPlan = !opts.queue && !opts.ticketExplicit && (opts.mode === "run" || opts.mode === "demo");
  if (opts.plan || opts.planFile || autoPlan) {
    let planned;
    try {
      planned = await runPlanPhase(opts);
    } catch (err) {
      console.error("PLAN REFUSED: " + (err.message || err));
      process.exitCode = 1;
      return;
    }
    if (planned.code !== 0) { process.exitCode = planned.code; return; }
    if (opts.plan || opts.planFile) { process.exitCode = 0; return; }
    opts.queue = planned.queueDir;
    opts.acceptance = true;
  }
  let code = 0;
  if (opts.queue) {
    code = await runQueue(opts);
  } else {
    const ticket = validateTicket(JSON.parse(fs.readFileSync(path.resolve(opts.ticket), "utf8")));
    const res = await runSingleTicket(ticket, opts);
    code = res.exitCode;
  }
  if (opts.acceptance && opts.queue) {
    const queueDir = path.resolve(opts.queue);
    const tickets = fs.readdirSync(queueDir).filter((f) => f.endsWith(".json")).sort()
      .map((f) => JSON.parse(fs.readFileSync(path.join(queueDir, f), "utf8")));
    try {
      process.exitCode = await runAcceptancePhase(opts, tickets, code);
    } catch (err) {
      console.error("ACCEPTANCE ERROR: " + (err.message || err));
      process.exitCode = 1;
    }
    return;
  }
  process.exitCode = code;
}

if (import.meta.url === "file://" + process.argv[1]) {
  main().catch((err) => {
    console.error("NOODLE-RUN ERROR:", err.message || err);
    process.exit(1);
  });
}
