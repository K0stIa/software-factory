#!/usr/bin/env node
// Layer 2 Agents orchestrator:
// - Lead runs in a container with the target repo mounted READ-ONLY (:ro,Z) and only splits/checks.
// - Each worker runs in its own fresh container sf-worker-<id>-<pid> on an isolated copy of the target repo.
// - Enforces ledger budget cap + ticket.budgetUsd before dispatching any work.
// - Supports single --ticket or multi-ticket DAG --queue with --dependsOn and --concurrency.
// - Verifies worker output with ticket/layer gates before marking a ticket done (and optional --apply).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkBudget, summarizeLedger, reserveForks, releaseReservation, refreshReservations, readLedger, DEFAULT_LEDGER } from "./ledger.mjs";
import { parseChecklist, checkAcceptance } from "./acceptance.mjs";

const FACTORY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REQUIRED_FIELDS = ["id", "outcome", "constraints", "verify", "budgetUsd"];
const INSTALL_CMD = /\bnpm\s+(install|ci|i)\b/;
const SKIP_COPY = new Set([".git", "node_modules", "secrets", "evidence"]);

const SECRET_PATTERNS = [
  /\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g,
  /\b(sk-[A-Za-z0-9_-]{20,})\b/g,
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
];

export function redactSecrets(text) {
  let out = String(text || "");
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (m, prefix) => (prefix && /^Bearer\s+/i.test(prefix) ? prefix + "[REDACTED]" : "[REDACTED]"));
  }
  return out;
}

export function validateTicket(ticket) {
  for (const f of REQUIRED_FIELDS) {
    if (ticket[f] === undefined || ticket[f] === null || ticket[f] === "") {
      throw new Error("Ticket missing required field: " + f);
    }
  }
  if (!Array.isArray(ticket.constraints) || ticket.constraints.length === 0) {
    throw new Error("Ticket constraints must be a non-empty array");
  }
  if (!Array.isArray(ticket.verify) || ticket.verify.length === 0) {
    throw new Error("Ticket verify must be a non-empty array");
  }
  if (typeof ticket.budgetUsd !== "number" || !Number.isFinite(ticket.budgetUsd) || ticket.budgetUsd <= 0) {
    throw new Error("Ticket budgetUsd must be a positive number");
  }
  if (ticket.dependsOn !== undefined && !Array.isArray(ticket.dependsOn)) {
    throw new Error("Ticket dependsOn must be an array of ticket ids");
  }
  if (ticket.forks !== undefined) checkForks(ticket.forks);
  return ticket;
}

function checkForks(n) {
  if (!Number.isInteger(n) || n < 1) throw new Error("forks must be a positive integer, got " + JSON.stringify(n));
  return n;
}

function forkCount(ticket, opts) {
  return checkForks(ticket.forks !== undefined ? ticket.forks : (opts.forks ?? 1));
}

function runPodmanAsync(args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn("podman", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, opts.timeout || 240000);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? 124 : (code ?? 1), stdout, stderr });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: stderr + "\n" + err.message });
    });
  });
}

function copyRepoForWorker(repoRoot) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-worker-repo-"));
  for (const entry of fs.readdirSync(repoRoot)) {
    if (SKIP_COPY.has(entry)) continue;
    fs.cpSync(path.join(repoRoot, entry), path.join(tmp, entry), { recursive: true });
  }
  return tmp;
}

function computeRepoDiff(repoRoot, workerCopy, includeNewFiles = false) {
  const diffRes = spawnSync(
    "diff",
    [includeNewFiles ? "-ruN" : "-ru", "-x", ".git", "-x", "node_modules", "-x", "secrets", "-x", "evidence", repoRoot, workerCopy],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  return diffRes.stdout || "";
}

function syncDirRecursive(srcDir, dstDir, isRoot = false) {
  fs.mkdirSync(dstDir, { recursive: true });
  const srcEntries = new Set(fs.readdirSync(srcDir));
  for (const entry of fs.readdirSync(dstDir)) {
    if (isRoot && SKIP_COPY.has(entry)) continue;
    if (!srcEntries.has(entry)) {
      fs.rmSync(path.join(dstDir, entry), { recursive: true, force: true });
    }
  }
  for (const entry of srcEntries) {
    if (isRoot && SKIP_COPY.has(entry)) continue;
    const s = path.join(srcDir, entry);
    const d = path.join(dstDir, entry);
    const st = fs.lstatSync(s);
    if (st.isDirectory()) {
      if (fs.existsSync(d) && !fs.lstatSync(d).isDirectory()) fs.rmSync(d, { force: true });
      syncDirRecursive(s, d, false);
    } else {
      fs.cpSync(s, d, { force: true });
    }
  }
}

function applyWorkerCopyToRepo(workerCopy, repoRoot) {
  syncDirRecursive(workerCopy, repoRoot, true);
}

function gitCheckpointCommit(repoRoot, ticketId) {
  if (!fs.existsSync(path.join(repoRoot, ".git"))) return null;
  spawnSync("git", ["-C", repoRoot, "add", "-A"], { encoding: "utf8" });
  const st = spawnSync("git", ["-C", repoRoot, "status", "--porcelain"], { encoding: "utf8" });
  if (!st.stdout || !st.stdout.trim()) return null;
  const cm = spawnSync("git", ["-C", repoRoot, "commit", "-m", "feat(factory): apply ticket " + ticketId], { encoding: "utf8" });
  if (cm.status !== 0) {
    throw new Error("git commit failed: " + (cm.stderr || cm.stdout));
  }
  const sha = spawnSync("git", ["-C", repoRoot, "rev-parse", "--short", "HEAD"], { encoding: "utf8" });
  return (sha.stdout || "").trim() || null;
}

function ticketCommittedInRepo(repoRoot, ticketId) {
  if (!fs.existsSync(path.join(repoRoot, ".git"))) return false;
  const log = spawnSync("git", ["-C", repoRoot, "log", "--format=%s"], { encoding: "utf8" });
  return (log.stdout || "").split(/\r?\n/).includes("feat(factory): apply ticket " + ticketId);
}

function safeContainerName(prefix, id) {
  return (prefix + "-" + String(id).replace(/[^a-zA-Z0-9_.-]/g, "-") + "-" + process.pid + "-" + Math.random().toString(36).slice(2, 6)).slice(0, 60);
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
    workerIndex: "1",
    concurrency: 1,
    concurrencyExplicit: false,
    forks: 1,
    retries: 0,
    apply: false,
    commit: false,
    resume: false,
    acceptance: false,
    acceptanceChecklist: null,
    acceptanceRounds: 2,
    acceptCli: "claude",
    acceptModel: "claude-sonnet-5-5",
    plan: false,
    planFile: null,
    planRounds: 2,
    planDir: null,
    ticketExplicit: false,
    maxDiffLines: null,
    stopAt: null,
    maxMinutes: null,
    keepGoing: true,
    review: false,
    reviewRounds: 2,
    reviewCli: "claude",
    reviewModel: "claude-sonnet-5-5",
    reviewFile: null,
    branchPrefix: null,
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
    else if (a === "--worker") opts.workerIndex = argv[++i];
    else if (a === "--concurrency") { opts.concurrency = Math.max(1, Number(argv[++i]) || 1); opts.concurrencyExplicit = true; }
    else if (a === "--forks") {
      const raw = argv[++i];
      if (!raw || !/^[1-9][0-9]*$/.test(raw)) throw new Error("--forks must be a positive integer");
      opts.forks = checkForks(Number(raw));
    }
    else if (a === "--retries") opts.retries = Math.max(0, Number(argv[++i]) || 0);
    else if (a === "--apply") opts.apply = true;
    else if (a === "--commit") opts.commit = true;
    else if (a === "--resume") opts.resume = true;
    else if (a === "--acceptance") opts.acceptance = true;
    else if (a === "--acceptance-checklist") opts.acceptanceChecklist = argv[++i];
    else if (a === "--plan") opts.plan = true;
    else if (a === "--plan-file") opts.planFile = argv[++i];
    else if (a === "--plan-rounds") opts.planRounds = Math.max(0, Number(argv[++i]) || 0);
    else if (a === "--plan-dir") opts.planDir = argv[++i];
    else if (a === "--acceptance-rounds") opts.acceptanceRounds = Math.max(0, Number(argv[++i]) || 0);
    else if (a === "--max-diff-lines") opts.maxDiffLines = Math.max(1, Number(argv[++i]) || 0);
    else if (a === "--stop-at") opts.stopAt = argv[++i];
    else if (a === "--max-minutes") opts.maxMinutes = Number(argv[++i]);
    else if (a === "--fail-fast") opts.keepGoing = false;
    else if (a === "--review") opts.review = true;
    else if (a === "--review-rounds") opts.reviewRounds = Math.max(1, Number(argv[++i]) || 2);
    else if (a === "--review-cli") opts.reviewCli = argv[++i];
    else if (a === "--review-model") opts.reviewModel = argv[++i];
    else if (a === "--review-file") { opts.reviewFile = argv[++i]; opts.review = true; }
    else if (a === "--branch-prefix") opts.branchPrefix = argv[++i];
  }
  return opts;
}

async function runSingleTicket(ticket, opts, ticketOutDir) {
  if (opts.fork) return runTicket(ticket, opts, ticketOutDir);
  const count = forkCount(ticket, opts);
  if (count === 1) return runTicket(ticket, opts, ticketOutDir);

  const ledgerPath = path.resolve(opts.ledger);
  const live = opts.mode === "demo" || opts.mode === "run";
  if (live) {
    // The lead brief also needs room; refuse before starting any container.
    const leadUsd = Math.min(0.1, ticket.budgetUsd);
    const pre = checkBudget(ledgerPath, opts.budgetUsd, ticket.budgetUsd * count + leadUsd);
    if (!pre.ok) {
      console.error("LEAD REFUSED (BUDGET BLOCKED): " + count + " forks: " + pre.reason);
      return { status: "budget_blocked", exitCode: 2 };
    }
  }
  const reserved = reserveForks(ledgerPath, {
    count,
    estUsd: ticket.budgetUsd,
    budgetUsd: opts.budgetUsd,
    ticket: ticket.id,
    cli: ticket.cli || "claude",
    model: ticket.model || "claude-haiku-5-5",
  });
  if (!reserved.ok) {
    console.error("LEAD REFUSED (BUDGET BLOCKED): " + count + " forks: " + reserved.reason);
    return { status: "budget_blocked", exitCode: 2 };
  }
  console.log("FORKS RESERVED: " + count + " x $" + ticket.budgetUsd + " for ticket " + ticket.id);
  try {
    return await runTicket(ticket, { ...opts, forkGroup: reserved.forks }, ticketOutDir);
  } finally {
    for (const f of reserved.forks) releaseReservation(ledgerPath, f.reservationId);
  }
}

// Only gate-passing forks are ranked. Default rule follows the night-factory article:
// smaller net diff, then faster verification, then lower cost, then lower fork number.
function compareForks(a, b) {
  const net = (f) => f.state.diffStats.added - f.state.diffStats.removed;
  return net(a) - net(b)
    || a.gateMs - b.gateMs
    || a.costUsd - b.costUsd
    || a.index - b.index;
}

async function runForks(ticket, opts, ticketOutDir, leadBrief) {
  const group = opts.forkGroup;
  const ledgerPath = path.resolve(opts.ledger);
  const repoRoot = path.resolve(opts.repo);
  const evidenceRoot = path.resolve(opts.outDir);
  const forksDir = path.join(ticketOutDir, "forks");
  // Keep artifacts from earlier runs out of this run's selection.
  if (fs.existsSync(forksDir)) {
    const previous = path.join(ticketOutDir, "forks-previous-" + Date.now());
    fs.renameSync(forksDir, previous);
  }
  fs.mkdirSync(forksDir, { recursive: true });

  const limit = opts.concurrencyExplicit ? Math.min(group.length, Math.max(1, Math.floor(opts.concurrency))) : group.length;
  const forks = group.map((f) => ({
    ...f,
    count: group.length,
    leadBrief,
    outDir: path.join(forksDir, f.id),
    state: null,
  }));
  // All forks start from the same files, even when concurrency queues some of them.
  const copies = [];
  try {
    for (const f of forks) {
      f.workerCopy = copyRepoForWorker(repoRoot);
      copies.push(f.workerCopy);
      f.evidenceDir = path.join(f.outDir, "evidence");
      fs.mkdirSync(f.evidenceDir, { recursive: true });
      for (const source of [evidenceRoot, ticketOutDir]) {
        const checklist = path.join(source, "acceptance.json");
        if (fs.existsSync(checklist)) fs.copyFileSync(checklist, path.join(f.evidenceDir, "acceptance.json"));
      }
    }

    let next = 0;
    await Promise.all(Array.from({ length: limit }, async () => {
      while (next < forks.length) {
        const f = forks[next++];
        try {
          refreshReservations(ledgerPath, group.map((g) => g.reservationId));
          const res = await runTicket(ticket, { ...opts, forkGroup: null, fork: f }, f.outDir);
          if (!f.state) {
            const diffPath = path.join(f.outDir, "worker.diff");
            f.state = {
              allPass: false,
              gateResults: [],
              diffText: computeRepoDiff(repoRoot, f.workerCopy, true),
              diffStats: null,
              lastGateFailure: "worker " + res.status + " (exit " + res.exitCode + ")",
              workerName: "sf-worker-" + f.id,
            };
            f.state.diffStats = countDiffStats(f.state.diffText);
            fs.writeFileSync(diffPath, redactSecrets(f.state.diffText));
          }
          f.exitCode = res.exitCode;
        } catch (err) {
          f.exitCode = 1;
          f.state = {
            allPass: false, gateResults: [], diffText: "", diffStats: { added: 0, removed: 0, total: 0 },
            lastGateFailure: redactSecrets(err.message), workerName: "sf-worker-" + f.id,
          };
        } finally {
          releaseReservation(ledgerPath, f.reservationId);
          refreshReservations(ledgerPath, group.map((g) => g.reservationId));
        }
        f.costUsd = readLedger(ledgerPath)
          .filter((r) => r.ticket === ticket.id && r.fork === f.id && r.forkRun === f.runId)
          .reduce((sum, r) => sum + Number(r.estUsd || 0), 0);
        f.gateMs = f.gateMs || 0;
      }
    }));

    const ranked = forks.filter((f) => f.state && f.state.allPass).sort(compareForks);
    let winner = null;
    let reviewRound = 0;
    for (const f of ranked) {
      if (opts.review || opts.reviewFile) {
        if (reviewRound >= (opts.reviewRounds || 2)) break;
        reviewRound++;
        const rev = await runBlindReview({
          ticket,
          diffText: f.state.diffText,
          workerCopy: f.workerCopy,
          ticketOutDir: f.outDir,
          round: reviewRound,
          cli: opts.reviewCli,
          model: opts.reviewModel,
          reviewFile: opts.reviewFile,
          runPodmanAsync,
          safeContainerName,
          redactSecrets,
        });
        f.state.gateResults.push({
          cmd: "blind-review", ok: rev.ok, code: rev.ok ? 0 : 1,
          output: rev.ok ? "PASS" : "FAIL: " + rev.findings.join(" | "),
        });
        f.review = rev.ok ? "PASS" : "FAIL";
        console.log("GATE [" + (rev.ok ? "PASS" : "FAIL") + "] blind-review " + f.id + ": " + (rev.ok ? "PASS" : rev.findings.join(" | ")));
        if (!rev.ok) {
          f.state.allPass = false;
          f.state.lastGateFailure = "blind-review FAIL:\n" + rev.findings.map((x) => "- " + x).join("\n");
          continue;
        }
      }
      winner = f;
      break;
    }

    const rule = "gates passed; smallest net diff; fastest verification; lowest cost; lowest fork number; blind review must pass when enabled";
    const summary = {
      winner: winner ? winner.id : null,
      rule,
      forks: forks.map((f) => {
        const info = {
          fork: f.id,
          status: f === winner ? "winner" : f.state.allPass ? "passed" : "failed",
          diffStats: f.state.diffStats,
          netDiff: f.state.diffStats.added - f.state.diffStats.removed,
          gateMs: Math.round(f.gateMs),
          costUsd: f.costUsd,
          review: f.review || null,
          gates: f.state.gateResults.map(({ cmd, ok, code }) => ({ cmd, ok, code })),
        };
        fs.writeFileSync(path.join(f.outDir, "result.json"), JSON.stringify(info, null, 2) + "\n");
        return info;
      }),
    };
    fs.writeFileSync(path.join(forksDir, "selection.json"), JSON.stringify(summary, null, 2) + "\n");

    const chosen = winner || forks.find((f) => f.review === "FAIL") || forks[0];
    for (const name of ["worker.diff", "worker.log"]) {
      const src = path.join(chosen.outDir, name);
      const dst = path.join(ticketOutDir, name);
      if (fs.existsSync(src)) fs.copyFileSync(src, dst);
      else fs.rmSync(dst, { force: true });
    }

    const state = { ...chosen.state };
    if (winner) {
      console.log("FORK WINNER: " + winner.id + " (net diff " + (state.diffStats.added - state.diffStats.removed) + ", gates " + Math.round(winner.gateMs) + "ms, cost $" + winner.costUsd.toFixed(4) + ")");
    } else {
      state.allPass = false;
      state.lastGateFailure = "all " + forks.length + " forks failed; " + forks.map((f) => f.id + ": " + String(f.state.lastGateFailure || "failed").split("\n")[0]).join("; ");
    }
    return await finishTicket({
      ticket, opts, ticketOutDir, repoRoot,
      workerCopy: chosen.workerCopy,
      isLive: opts.mode === "demo" || opts.mode === "run",
      leadBrief,
      ...state,
      extra: { forks: summary },
    });
  } finally {
    for (const c of copies) fs.rmSync(c, { recursive: true, force: true });
  }
}

async function runTicket(ticket, opts, ticketOutDir) {
  const repoRoot = path.resolve(opts.repo);
  const ledgerPath = path.resolve(opts.ledger);
  const ledgerDir = path.dirname(ledgerPath);
  const ledgerInContainer = "/sf-ledger/" + path.basename(ledgerPath);
  const evidenceRoot = opts.fork ? opts.fork.evidenceDir : path.resolve(opts.outDir);
  fs.mkdirSync(ledgerDir, { recursive: true });
  fs.mkdirSync(ticketOutDir, { recursive: true });
  fs.mkdirSync(evidenceRoot, { recursive: true });

  // 1. Refuse new work when ledger cap or ticket.budgetUsd would exceed cap
  if (!opts.fork && !opts.forkGroup) {
    const budget = checkBudget(ledgerPath, opts.budgetUsd, ticket.budgetUsd);
    if (!budget.ok) {
      console.error("LEAD REFUSED (BUDGET BLOCKED): " + budget.reason);
      return { status: "budget_blocked", exitCode: 2 };
    }
    console.log("LEAD BUDGET OK: $" + budget.summary.totalUsd + "/$" + budget.summary.budgetUsd + " (ticket cap $" + ticket.budgetUsd + ")");
  }

  const budgetEnvArgs = opts.budgetUsd != null && Number.isFinite(opts.budgetUsd)
    ? ["-e", "SF_BUDGET_USD=" + String(opts.budgetUsd)]
    : [];

  const isLive = opts.mode === "demo" || opts.mode === "run";
  let leadBrief;
  if (opts.fork) {
    leadBrief = opts.fork.leadBrief;
  } else {
    // 2. Lead container: mounts target repo READ-ONLY (:ro,Z) and proves write attempt fails
    const leadName = safeContainerName("sf-lead", ticket.id);
    const leadProbe = await runPodmanAsync([
      "run", "--rm", "--name", leadName, "--network", "sf",
      "--userns", "keep-id", "--user", "1000:1000",
      "-v", repoRoot + ":/work:ro,Z",
      "-w", "/work",
      "localhost/sf-agent:local",
      "sh", "-c",
      "if touch /work/.sf-lead-write-probe 2>/dev/null; then echo FAIL_WROTE; exit 1; fi; echo PASS lead-readonly write-blocked",
    ]);
    if (leadProbe.code !== 0 || !leadProbe.stdout.includes("PASS lead-readonly")) {
      console.error("FAIL lead read-only check:", leadProbe.stdout, leadProbe.stderr);
      return { status: "error", exitCode: 1 };
    }
    console.log(leadProbe.stdout.trim());

    leadBrief = "Split: 1 worker ticket (" + ticket.id + ") -> " + ticket.outcome;
    if (isLive) {
      const leadPrompt = [
        "You are the Lead agent. You NEVER write code. Restate the goal in 1 sentence and output a 3-bullet worker brief for this ticket:",
        JSON.stringify({ id: ticket.id, outcome: ticket.outcome, constraints: ticket.constraints, files: ticket.files || [] }),
      ].join("\n");
      const leadRun = await runPodmanAsync([
        "run", "--rm", "--name", safeContainerName("sf-lead-plan", ticket.id), "--network", "sf",
        "--userns", "keep-id", "--user", "1000:1000",
        ...budgetEnvArgs,
        "-v", repoRoot + ":/work:ro,Z",
        "-v", FACTORY_ROOT + ":/sf-factory:ro,Z",
        "-v", path.join(FACTORY_ROOT, "secrets") + ":/sf-secrets:ro,Z",
        "-v", ledgerDir + ":/sf-ledger:Z",
        "-w", "/work",
        "localhost/sf-agent:local",
        "node", "/sf-factory/layers/2-agents/run-agent.mjs",
        "--cli", ticket.leadCli || ticket.cli || "claude",
        "--model", ticket.leadModel || ticket.model || "claude-haiku-5-5",
        "--role", "lead",
        "--ticket", ticket.id,
        "--secrets", "/sf-secrets",
        "--ledger", ledgerInContainer,
        "--est-usd", String(Math.min(0.1, ticket.budgetUsd)),
        "--max-budget-usd", String(Math.min(0.25, ticket.budgetUsd)),
        "--read-only-tools",
        "--prompt", leadPrompt,
      ]);
      if (leadRun.code !== 0) {
        console.error("FAIL lead LLM split:", redactSecrets(leadRun.stdout), redactSecrets(leadRun.stderr));
        return { status: "error", exitCode: leadRun.code === 2 ? 2 : 1 };
      }
      leadBrief = redactSecrets(leadRun.stdout.trim());
    }
    console.log("LEAD SPLIT:\n" + leadBrief);

  }
  if (opts.forkGroup) return runForks(ticket, opts, ticketOutDir, leadBrief);

  // 3. Dispatch worker in its own fresh container on an isolated repo copy
  const workerCopy = opts.fork ? opts.fork.workerCopy : copyRepoForWorker(repoRoot);
  const workerName = safeContainerName("sf-worker-" + opts.workerIndex + (opts.fork ? "-" + opts.fork.id : ""), ticket.id);
  try {
    const commonMounts = [
      "-v", workerCopy + ":/work:Z",
      "-v", FACTORY_ROOT + ":/sf-factory:ro,Z",
      "-v", evidenceRoot + ":/sf-evidence:Z",
    ];
    if (fs.existsSync(path.join(repoRoot, "node_modules"))) {
      commonMounts.push("-v", path.join(repoRoot, "node_modules") + ":/work/node_modules:ro,Z");
    }
    // Install gates must be able to write node_modules; give them a private copy instead of the read-only mount.
    const installMounts = commonMounts.slice(0, 6);
    if (fs.existsSync(path.join(repoRoot, "node_modules")) && !fs.existsSync(path.join(workerCopy, "node_modules"))) {
      fs.cpSync(path.join(repoRoot, "node_modules"), path.join(workerCopy, "node_modules"), { recursive: true });
    }

    let lastGateFailure = "";
    let previousGateFailure = "";
    let allPass = false;
    let gateResults = [];
    let diffText = "";
    let diffStats = { added: 0, removed: 0, total: 0 };
    let lastWorkerLog = "";
    const maxAttempts = isLive ? opts.retries + 1 : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (isLive) {
        const promptParts = [
          "Before editing, restate the goal and smallest change in 2 lines.",
          "Ticket " + ticket.id + ": " + ticket.outcome,
          "Lead brief:\n" + leadBrief,
          "Constraints:",
          ...ticket.constraints.map((c) => "- " + c),
        ];
        if (Array.isArray(ticket.files) && ticket.files.length > 0) {
          promptParts.push("Target files: " + ticket.files.join(", "));
        }
        if (lastGateFailure) {
          promptParts.push("Previous attempt failed verification. Fix the root cause:\n" + lastGateFailure);
        }
        if (opts.fork) {
          promptParts.push(opts.fork.index === 1
            ? "You are attempt 1 of " + opts.fork.count + " on this ticket. Take the most obvious approach."
            : "You are attempt " + opts.fork.index + " of " + opts.fork.count + " on this ticket. Attempt 1 is taking the most obvious approach. Take a genuinely different one: different data flow or a smaller change that solves the same outcome. Same verify, same constraints, same budget.");
        }
        promptParts.push("Implement the minimal clean change now.");

        let forkRemaining = ticket.budgetUsd;
        if (opts.fork && attempt > 1) {
          const spent = readLedger(ledgerPath)
            .filter((r) => r.ticket === ticket.id && r.fork === opts.fork.id && r.forkRun === opts.fork.runId)
            .reduce((sum, r) => sum + Number(r.estUsd || 0), 0);
          forkRemaining = Math.round((ticket.budgetUsd - spent) * 1000000) / 1000000;
          if (forkRemaining <= 0) {
            console.error("FAIL " + opts.fork.id + ": fork budget exhausted");
            return { status: "error", exitCode: 2 };
          }
        }
        const wRun = await runPodmanAsync([
          "run", "--rm", "--name", safeContainerName("sf-worker-" + opts.workerIndex + (opts.fork ? "-" + opts.fork.id : ""), ticket.id + "-a" + attempt), "--network", "sf",
          "--userns", "keep-id", "--user", "1000:1000",
          ...budgetEnvArgs,
          ...commonMounts,
          "-v", path.join(FACTORY_ROOT, "secrets") + ":/sf-secrets:ro,Z",
          "-v", ledgerDir + ":/sf-ledger:Z",
          "-w", "/work",
          "localhost/sf-agent:local",
          "node", "/sf-factory/layers/2-agents/run-agent.mjs",
          "--allow-write",
          "--cli", ticket.cli || "claude",
          "--model", ticket.model || "claude-haiku-5-5",
          "--role", "worker",
          "--ticket", ticket.id,
          "--secrets", "/sf-secrets",
          "--ledger", ledgerInContainer,
          "--est-usd", String(opts.fork && attempt > 1 ? forkRemaining : Math.min(ticket.budgetUsd, 0.5)),
          "--max-budget-usd", String(opts.fork && attempt > 1 ? forkRemaining : ticket.budgetUsd),
          "--timeout-ms", String(ticket.timeoutMs || 300000),
          ...(opts.fork ? [
            "--fork", opts.fork.id,
            "--fork-run", opts.fork.runId,
            ...(attempt === 1 ? ["--reservation", opts.fork.reservationId] : []),
          ] : []),
          "--prompt", promptParts.join("\n"),
        ], { timeout: (ticket.timeoutMs || 300000) + 30000 });
        fs.writeFileSync(path.join(ticketOutDir, "worker.log"), redactSecrets(wRun.stdout + "\n" + wRun.stderr));
        if (wRun.code !== 0) {
          console.error("FAIL worker run exited", wRun.code);
          return { status: "error", exitCode: wRun.code === 2 ? 2 : 1 };
        }
        console.log("PASS worker " + workerName + " finished (attempt " + attempt + "/" + maxAttempts + ")");
      } else if (opts.mode === "reject-mutant") {
        const target = path.join(workerCopy, "app/src/features/counter/Counter.tsx");
        const orig = fs.readFileSync(target, "utf8");
        const broken = orig
          .replace('import { useState } from "react";', 'import { useState, useEffect } from "react";')
          .replace("const [count, setCount] = useState(0);", "const [count, setCount] = useState(0);\n  useEffect(() => {}, [count]);");
        fs.writeFileSync(target, broken);
        console.log("MUTANT worker " + workerName + " planted forbidden useEffect");
      } else {
        console.log("PASS worker " + workerName + " ready on isolated repo copy");
      }

      diffText = computeRepoDiff(repoRoot, workerCopy, Boolean(opts.fork));
      diffStats = countDiffStats(diffText);
      fs.writeFileSync(path.join(ticketOutDir, "worker.diff"), redactSecrets(diffText));

      // 4. Lead verifies worker result with gates inside container
      const verifyCmds = isLive
        ? ticket.verify
        : [
            "sh layers/4-codebase/check.sh",
            "sh layers/5-cleanup/check.sh",
            "node layers/6-proof/control.mjs --out /sf-evidence/layer2-check",
          ];

      gateResults = [];
      allPass = true;
      lastGateFailure = "";
      const gateStart = performance.now();
      const maxDiff = Number.isFinite(ticket.maxDiffLines) ? ticket.maxDiffLines : opts.maxDiffLines;
      if (maxDiff != null && maxDiff > 0 && diffStats.total > maxDiff) {
        const msg = "diff-budget: " + diffStats.total + " changed lines (+" + diffStats.added + "/-" + diffStats.removed + ") exceeds cap " + maxDiff;
        gateResults.push({ cmd: "diff-budget", ok: false, code: 1, output: msg });
        console.log("GATE [FAIL] diff-budget: " + msg);
        allPass = false;
        lastGateFailure = msg;
      }
      for (let gi = 0; allPass && gi < verifyCmds.length; gi++) {
        const cmd = verifyCmds[gi];
        const gRun = await runPodmanAsync([
          "run", "--rm", "--name", safeContainerName("sf-gate-" + gi, ticket.id), "--network", "sf",
          "--userns", "keep-id", "--user", "1000:1000",
          "-e", "SF_FACTORY_DIR=/sf-factory",
          ...(INSTALL_CMD.test(cmd) ? installMounts : commonMounts),
          "-w", "/work",
          "localhost/sf-factory:local",
          "sh", "-c", cmd,
        ], { timeout: ticket.gateTimeoutMs || 240000 });
        const ok = gRun.code === 0;
        const output = redactSecrets((gRun.stdout + "\n" + gRun.stderr).trim());
        gateResults.push({ cmd, ok, code: gRun.code, output });
        console.log("GATE [" + (ok ? "PASS" : "FAIL") + "] " + cmd);
        if (!ok) {
          allPass = false;
          lastGateFailure = cmd + " (exit " + gRun.code + "):\n" + output.slice(0, 1200);
          console.log(redactSecrets(gRun.stdout.slice(0, 600)));
          console.log(redactSecrets(gRun.stderr.slice(0, 600)));
          break;
        }
      }
      if (opts.fork) opts.fork.gateMs = performance.now() - gateStart;
      if (!opts.fork && allPass && (opts.review || opts.reviewFile)) {
        const rev = await runBlindReview({
          ticket,
          diffText,
          workerCopy,
          ticketOutDir,
          round: attempt,
          cli: opts.reviewCli,
          model: opts.reviewModel,
          reviewFile: opts.reviewFile,
          runPodmanAsync,
          safeContainerName,
          redactSecrets,
        });
        gateResults.push({
          cmd: "blind-review",
          ok: rev.ok,
          code: rev.ok ? 0 : 1,
          output: rev.ok ? "PASS" : "FAIL: " + rev.findings.join(" | "),
        });
        console.log("GATE [" + (rev.ok ? "PASS" : "FAIL") + "] blind-review: " + (rev.ok ? "PASS" : rev.findings.join(" | ")));
        if (!rev.ok) {
          allPass = false;
          lastGateFailure = "blind-review FAIL:\n" + rev.findings.map((f) => "- " + f).join("\n");
        }
      }
      if (allPass) break;
      if (lastGateFailure && lastGateFailure === previousGateFailure) {
        console.log("RETRY STOP: attempt " + attempt + " failed the same gate with the same output; retrying cannot help");
        break;
      }
      previousGateFailure = lastGateFailure;
    }

    const state = { workerName, allPass, gateResults, diffText, diffStats, lastGateFailure, lastWorkerLog };
    if (opts.fork) {
      opts.fork.state = state;
      return { status: allPass ? "done" : "rejected", exitCode: allPass ? 0 : 1 };
    }
    return await finishTicket({ ticket, opts, ticketOutDir, repoRoot, workerCopy, isLive, leadBrief, ...state });
  } finally {
    if (!opts.fork) fs.rmSync(workerCopy, { recursive: true, force: true });
  }
}

async function finishTicket({ ticket, opts, ticketOutDir, repoRoot, workerCopy, isLive, leadBrief, workerName, allPass, gateResults, diffText, diffStats, lastGateFailure, lastWorkerLog = "", extra = {} }) {
  let commitSha = null;
  let ticketBranch = null;
  if (allPass && opts.apply && opts.branchPrefix) {
    const br = commitOnBranch({ workerCopy, repoRoot, ticketId: ticket.id, branchPrefix: opts.branchPrefix, applyFn: applyWorkerCopyToRepo, commitFn: gitCheckpointCommit });
    ticketBranch = br.branch;
    commitSha = br.sha;
    console.log("BRANCH COMMIT: " + ticketBranch + " @ " + (commitSha || "no-changes") + " (restored " + br.baseRef + ")");
  } else if (allPass && opts.apply && isLive) {
    const oldPkgPath = path.join(repoRoot, "package.json");
    const newPkgPath = path.join(workerCopy, "package.json");
    const oldPkg = fs.existsSync(oldPkgPath) ? fs.readFileSync(oldPkgPath, "utf8") : null;
    const newPkg = fs.existsSync(newPkgPath) ? fs.readFileSync(newPkgPath, "utf8") : null;
    applyWorkerCopyToRepo(workerCopy, repoRoot);
    console.log("APPLIED verified worker changes to " + repoRoot);
    if (newPkg && (newPkg !== oldPkg || !fs.existsSync(path.join(repoRoot, "node_modules")))) {
      console.log("SYNCING target node_modules via npm install...");
      const inst = await runPodmanAsync([
        "run", "--rm", "--name", safeContainerName("sf-npm", ticket.id), "--network", "sf",
        "--userns", "keep-id", "--user", "1000:1000",
        "-v", repoRoot + ":/work:Z",
        "-w", "/work",
        "localhost/sf-factory:local",
        "npm", "install", "--no-audit", "--no-fund",
      ], { timeout: 300000 });
      if (inst.code !== 0) {
        console.error("FAIL post-apply npm install:", inst.stdout.slice(-600), inst.stderr.slice(-600));
        return { status: "error", exitCode: 1 };
      }
      console.log("PASS target node_modules synced");
    }
    if (opts.commit) {
      commitSha = gitCheckpointCommit(repoRoot, ticket.id);
      if (commitSha) console.log("COMMITTED checkpoint " + commitSha + " for " + ticket.id);
    }
  }

  const status = allPass ? "done" : "rejected";
  const result = {
    ticketId: ticket.id,
    mode: opts.mode,
    workerContainer: workerName,
    status,
    commitSha,
    branch: ticketBranch,
    leadBrief,
    diffBytes: diffText.length,
    diffStats,
    gates: gateResults.map(({ cmd, ok, code }) => ({ cmd, ok, code })),
    verifiedAt: new Date().toISOString(),
    ...extra,
  };
  fs.writeFileSync(path.join(ticketOutDir, "result.json"), JSON.stringify(result, null, 2) + "\n");

  if (!allPass) {
    const parkDir = parkTicket(path.resolve(opts.outDir), ticket, {
      reason: "gate_failed",
      diffText: redactSecrets(diffText),
      diffStats,
      failedGate: lastGateFailure,
      workerLog: lastWorkerLog,
    });
    console.error("LEAD STATUS: REJECTED ticket " + ticket.id + " (notes: " + parkDir + ")");
    return { status: "rejected", exitCode: 1 };
  }
  console.log("LEAD STATUS: DONE ticket " + ticket.id + " (all gates passed)");
  return { status: "done", exitCode: 0 };
}

async function runQueue(opts) {
  const queueDir = path.resolve(opts.queue);
  const files = fs.readdirSync(queueDir).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) throw new Error("No ticket JSON files found in " + queueDir);
  const tickets = files.map((f) => validateTicket(JSON.parse(fs.readFileSync(path.join(queueDir, f), "utf8"))));
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const done = new Set();
  const failed = new Set();
  const parked = new Set();
  const blockedSet = new Set();
  const running = new Set();
  const deadlineMs = parseStopDeadline({ stopAt: opts.stopAt, maxMinutes: opts.maxMinutes });
  const order = [];
  const effectiveConcurrency = opts.apply ? 1 : opts.concurrency;
  if (opts.resume) {
    for (const t of tickets) {
      const rp = path.join(path.resolve(opts.outDir), t.id, "result.json");
      if (fs.existsSync(rp)) {
        try {
          const prev = JSON.parse(fs.readFileSync(rp, "utf8"));
          if (prev && prev.status === "done") {
            done.add(t.id);
            order.push(t.id);
            console.log("RESUME SKIP (already done): " + t.id);
            continue;
          }
        } catch {}
      }
      if (!done.has(t.id) && ticketCommittedInRepo(path.resolve(opts.repo), t.id)) {
        done.add(t.id);
        order.push(t.id);
        console.log("RESUME SKIP (checkpoint commit exists): " + t.id);
      }
    }
  }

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
      !done.has(t.id) &&
      !failed.has(t.id) &&
      !running.has(t.id) &&
      (t.dependsOn || []).every((dep) => done.has(dep)),
    );
    if (ready.length === 0) {
      const blocked = tickets.filter((t) => !done.has(t.id) && !failed.has(t.id) && !parked.has(t.id));
      if (failed.size === 0) {
        throw new Error("Queue deadlock; cannot schedule: " + blocked.map((t) => t.id).join(", "));
      }
      for (const t of blocked) {
        parkTicket(path.resolve(opts.outDir), t, { reason: "dependency_failed", failedGate: "blocked by failed dependency: " + (t.dependsOn || []).join(",") });
        blockedSet.add(t.id);
      }
      break;
    }
    let batch = ready.slice(0, effectiveConcurrency);
    if (opts.concurrencyExplicit && ready.some((t) => forkCount(t, opts) > 1)) {
      batch = [];
      let slots = 0;
      for (const t of ready) {
        const need = Math.min(forkCount(t, opts), Math.max(1, Math.floor(opts.concurrency)));
        if (batch.length > 0 && (opts.apply || slots + need > opts.concurrency)) break;
        batch.push(t);
        slots += need;
      }
    }
    await Promise.all(batch.map(async (t, idx) => {
      running.add(t.id);
      const tOut = path.join(path.resolve(opts.outDir), t.id);
      const res = await runSingleTicket(t, { ...opts, workerIndex: String(idx + 1) }, tOut);
      running.delete(t.id);
      if (res.status === "done") {
        done.add(t.id);
        order.push(t.id);
      } else {
        failed.add(t.id);
      }
    }));
    if (failed.size > 0 && !opts.keepGoing) break;
  }

  const summary = { total: tickets.length, done: order, failed: Array.from(failed), parked: Array.from(parked), blocked: Array.from(blockedSet) };
  fs.writeFileSync(path.join(path.resolve(opts.outDir), "queue-summary.json"), JSON.stringify(summary, null, 2) + "\n");
  buildDigest({ outDir: opts.outDir, ledgerPath: opts.ledger });
  console.log("QUEUE SUMMARY: done=" + order.join(",") + " failed=" + Array.from(failed).join(",") + " parked=" + Array.from(parked).join(","));
  return failed.size === 0 ? 0 : 1;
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

// ---- Spec acceptance phase (runs after the queue) ----

const ACCEPT_TICKET_ID = "accept-lead";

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

function runAcceptanceCheck(repo, checklistPath) {
  const checklist = parseChecklist(fs.readFileSync(checklistPath, "utf8"));
  const results = checkAcceptance(repo, checklist);
  for (const r of results) {
    console.log("  " + (r.ok ? "PASS " : "FAIL ") + r.id + " [" + r.kind + "]" + (r.ok ? "" : ": " + r.reason));
  }
  const failed = results.filter((r) => !r.ok);
  console.log(failed.length === 0
    ? "ACCEPTANCE: PASS " + results.length + "/" + results.length
    : "ACCEPTANCE: FAIL " + failed.length + "/" + results.length + " missing: " + failed.map((r) => r.id).join(", "));
  return { results, failed, total: results.length };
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
  const ledgerPath = path.resolve(opts.ledger);
  const ledgerDir = path.dirname(ledgerPath);
  const budgetEnvArgs = opts.budgetUsd != null && Number.isFinite(opts.budgetUsd) ? ["-e", "SF_BUDGET_USD=" + String(opts.budgetUsd)] : [];
  const leadRun = await runPodmanAsync([
    "run", "--rm", "--name", safeContainerName("sf-lead-accept", "spec"), "--network", "sf",
    "--userns", "keep-id", "--user", "1000:1000",
    ...budgetEnvArgs,
    "-v", repoRoot + ":/work:ro,Z",
    "-v", FACTORY_ROOT + ":/sf-factory:ro,Z",
    "-v", path.join(FACTORY_ROOT, "secrets") + ":/sf-secrets:ro,Z",
    "-v", ledgerDir + ":/sf-ledger:Z",
    "-w", "/work",
    "localhost/sf-agent:local",
    "node", "/sf-factory/layers/2-agents/run-agent.mjs",
    "--cli", opts.acceptCli,
    "--model", opts.acceptModel,
    "--role", "lead",
    "--ticket", ACCEPT_TICKET_ID,
    "--secrets", "/sf-secrets",
    "--ledger", "/sf-ledger/" + path.basename(ledgerPath),
    "--est-usd", "0.1",
    "--max-budget-usd", "0.5",
    "--read-only-tools",
    "--prompt", acceptanceLeadPrompt(specName),
  ], { timeout: 300000 });
  fs.writeFileSync(path.join(outDir, "acceptance-lead.log"), redactSecrets(leadRun.stdout + "\n" + leadRun.stderr));
  if (leadRun.code !== 0) throw new Error("acceptance: lead failed to derive checklist (exit " + leadRun.code + ")");
  const checklist = parseChecklist(leadRun.stdout);
  fs.writeFileSync(checklistPath, JSON.stringify(checklist, null, 2) + "\n");
  console.log("ACCEPTANCE CHECKLIST: lead derived " + checklist.items.length + " items from " + specName);
  return checklistPath;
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

export async function runAcceptancePhase(opts, queueTickets, queueCode) {
  const repoRoot = path.resolve(opts.repo);
  const outDir = path.resolve(opts.outDir);
  const checklistPath = await deriveChecklist(opts, repoRoot, outDir);
  console.log("ACCEPTANCE CHECK (before follow-up):");
  let acc = runAcceptanceCheck(repoRoot, checklistPath);
  const followups = [];
  let round = 0;
  while (acc.failed.length > 0 && queueCode === 0 && opts.apply && round < opts.acceptanceRounds) {
    round++;
    const ticket = buildFollowupTicket(round, acc.failed, checklistPath, queueTickets);
    const ticketPath = path.join(outDir, ticket.id + ".json");
    fs.writeFileSync(ticketPath, JSON.stringify(ticket, null, 2) + "\n");
    console.log("ACCEPTANCE FOLLOW-UP ticket " + ticket.id + " written: " + ticketPath);
    const tOut = path.join(outDir, ticket.id);
    fs.mkdirSync(tOut, { recursive: true });
    fs.copyFileSync(checklistPath, path.join(tOut, "acceptance.json"));
    const res = await runSingleTicket(ticket, { ...opts, workerIndex: "1" }, tOut);
    followups.push({ id: ticket.id, status: res.status });
    if (res.status !== "done") break;
    console.log("ACCEPTANCE CHECK (after " + ticket.id + "):");
    acc = runAcceptanceCheck(repoRoot, checklistPath);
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

// ---- Lead planning phase: the lead writes the ticket DAG, the orchestrator validates and writes it ----
import { parsePlan, validatePlan } from "./plan.mjs";
import { countDiffStats, parseStopDeadline, isPastDeadline, parkTicket, commitOnBranch } from "./caps.mjs";
import { runBlindReview } from "./review.mjs";
import { buildDigest } from "./digest.mjs";

function planLeadPrompt(checklist, errors, previous) {
  const lines = [
    "You are the Lead agent. You NEVER write code and you cannot write files.",
    "Read SPEC.md (if present), AGENTS.md, and list the design assets under spec/ in this repository.",
    "Split the whole spec into a DAG of worker tickets. Output ONLY one JSON object, no prose, no code fence:",
    '{"tickets":[{"id":"001-scaffold","outcome":"...","constraints":["..."],"verify":["sh /sf-factory/layers/4-codebase/check.sh"],"budgetUsd":2,"dependsOn":[],"covers":["compose-bot"],"cli":"claude","model":"claude-sonnet-5-5","leadCli":"claude","leadModel":"claude-sonnet-5-5"}]}',
    "Rules: ids are unique slugs like 001-name; dependsOn lists ticket ids that must finish first; the DAG must be acyclic.",
    "Each ticket needs a non-empty constraints array, a non-empty verify array of shell commands run inside the gate container (the factory is mounted at /sf-factory, the repo at /work), and a positive budgetUsd.",
    "covers lists the ids of acceptance checklist items that the ticket delivers. EVERY checklist item below must be covered by at least one ticket (in covers, outcome, constraints or verify).",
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

async function callPlanLead(opts, repoRoot, outDir, round, prompt) {
  const ledgerPath = path.resolve(opts.ledger);
  const ledgerDir = path.dirname(ledgerPath);
  const budgetEnvArgs = opts.budgetUsd != null && Number.isFinite(opts.budgetUsd) ? ["-e", "SF_BUDGET_USD=" + String(opts.budgetUsd)] : [];
  const leadRun = await runPodmanAsync([
    "run", "--rm", "--name", safeContainerName("sf-lead-plan", "r" + round), "--network", "sf",
    "--userns", "keep-id", "--user", "1000:1000",
    ...budgetEnvArgs,
    "-v", repoRoot + ":/work:ro,Z",
    "-v", FACTORY_ROOT + ":/sf-factory:ro,Z",
    "-v", path.join(FACTORY_ROOT, "secrets") + ":/sf-secrets:ro,Z",
    "-v", ledgerDir + ":/sf-ledger:Z",
    "-w", "/work",
    "localhost/sf-agent:local",
    "node", "/sf-factory/layers/2-agents/run-agent.mjs",
    "--cli", opts.acceptCli,
    "--model", opts.acceptModel,
    "--role", "lead",
    "--ticket", "plan-lead",
    "--secrets", "/sf-secrets",
    "--ledger", "/sf-ledger/" + path.basename(ledgerPath),
    "--est-usd", "0.3",
    "--max-budget-usd", "1.5",
    "--timeout-ms", "600000",
    "--read-only-tools",
    "--prompt", prompt,
  ], { timeout: 660000 });
  fs.writeFileSync(path.join(outDir, "plan-lead-r" + round + ".log"), redactSecrets(leadRun.stdout + "\n" + leadRun.stderr));
  return leadRun;
}

function writePlanTickets(dir, tickets) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) if (f.endsWith(".json")) fs.rmSync(path.join(dir, f));
  tickets.forEach((t, i) => {
    const name = String(i + 1).padStart(3, "0") + "-" + t.id.replace(/^[0-9]+-/, "") + ".json";
    fs.writeFileSync(path.join(dir, name), JSON.stringify(t, null, 2) + "\n");
  });
}

export async function runPlanPhase(opts) {
  const repoRoot = path.resolve(opts.repo);
  const outDir = path.resolve(opts.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const checklistPath = await deriveChecklist({ ...opts, resume: true }, repoRoot, outDir);
  const checklist = parseChecklist(fs.readFileSync(checklistPath, "utf8"));
  const summary = summarizeLedger(path.resolve(opts.ledger), opts.budgetUsd);
  const remainingUsd = Math.max(0, summary.budgetUsd - summary.totalUsd);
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
      const leadRun = await callPlanLead(opts, repoRoot, outDir, round, planLeadPrompt(checklist, errors, previous));
      if (leadRun.code !== 0) {
        errors = ["lead exited " + leadRun.code];
        console.log("PLAN ROUND " + round + ": lead failed (exit " + leadRun.code + ")");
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
  const covered = Object.values(verdict.coverage).filter((h) => h.length > 0).length;
  for (const [id, hit] of Object.entries(verdict.coverage)) console.log("  COVER " + id + " <- " + hit.join(","));
  console.log("PLAN: VALID tickets=" + tickets.length + " budget=$" + verdict.budgetSum + " coverage=" + covered + "/" + checklist.items.length);
  console.log("PLAN WRITTEN: " + queueDir);
  return { code: 0, queueDir };
}

async function main() {
  const opts = parseArgs(process.argv);
  const releaseLock = acquireOutLock(opts.outDir);
  try {
    const autoPlan = !opts.queue && !opts.ticketExplicit && (opts.mode === "run" || opts.mode === "demo");
    if (opts.plan || opts.planFile || autoPlan) {
      const planned = await runPlanPhase(opts);
      if (planned.code !== 0) { process.exitCode = planned.code; return; }
      if (opts.plan || opts.planFile) { process.exitCode = 0; return; }
      opts.queue = planned.queueDir;
      opts.acceptance = true;
    }
    if (opts.queue) {
      const code = await runQueue(opts);
      if (opts.acceptance) {
        const queueDir = path.resolve(opts.queue);
        const tickets = fs.readdirSync(queueDir).filter((f) => f.endsWith(".json")).sort()
          .map((f) => JSON.parse(fs.readFileSync(path.join(queueDir, f), "utf8")));
        process.exitCode = await runAcceptancePhase(opts, tickets, code);
      } else {
        process.exitCode = code;
      }
      return;
    }
    const ticketPath = path.resolve(opts.ticket);
    const ticket = validateTicket(JSON.parse(fs.readFileSync(ticketPath, "utf8")));
    const res = await runSingleTicket(ticket, opts, path.resolve(opts.outDir));
    process.exitCode = res.exitCode;
  } finally {
    releaseLock();
  }
}

if (import.meta.url === "file://" + process.argv[1]) {
  main().catch((err) => {
    console.error("ORCHESTRATOR ERROR:", err.message);
    process.exit(1);
  });
}
