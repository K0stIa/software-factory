#!/usr/bin/env node
// Deterministic pre-merge gate runner for noodle-core Software Factory.
// Enforces diff-budget, Layers 4/5/6 inside sf-factory container, optional blind review,
// and optional SPEC acceptance coverage. Parks NOTES.md on any failure and exits non-zero.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { countDiffStats, parkTicket } from "./caps.mjs";
import { buildBlindReviewPrompt, buildReviewPassPrompt, formatFinding, loadReviewPolicy, parseReviewPasses, parseReviewVerdict, runBlindReview, summarizeReviewPasses } from "./review.mjs";
import { checkAcceptance, parseChecklist } from "./acceptance.mjs";
import { collectCallSites } from "./callsites.mjs";
import { budgetBeforeDispatch, DEFAULT_LEDGER } from "./ledger.mjs";

const FACTORY_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
export const DEFAULT_GATE_TIMEOUT_MS = 900000;

export function resolveGateTimeoutMs(explicit) {
  const n = Number(explicit ?? process.env.SF_GATE_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_GATE_TIMEOUT_MS;
}

// A verify command that exits 0 after running zero tests proved nothing: storybook
// --changed prints this when git cannot see the change (no .git in the gate container,
// or the driver already committed it), and node --test prints "tests 0" with no files.
const ZERO_TESTS_PATTERNS = [
  /\bno tests ran\b/i,
  /\bno test files found\b/i,
  /\bno tests found\b/i,
  /^\s*(?:\u2139|#)\s*tests\s+0\s*$/m,
  /\b0 passing\b/i,
  /\[no test files\]/i,
  /\brunning 0 tests\b/i,
];
function reportsPositiveTests(text) {
  return /\b[1-9]\d*\s+passing\b/i.test(text)
    || /\b[1-9]\d*\s+passed\b/i.test(text)
    || /\brunning\s+[1-9]\d*\s+tests\b/i.test(text)
    || /^ok\s+\S+/m.test(text)
    || /Passed:\s*[1-9]\d*/.test(text);
}

export function reportsZeroTests(output) {
  const text = String(output || "").replace(/\x1b\[[0-9;]*m/g, "");
  const strongZero = [
    /\bno tests ran\b/i,
    /\bno test files found\b/i,
    /\bno tests found\b/i,
    /^\s*(?:\u2139|#)\s*tests\s+0\s*$/m,
    /\b0 passing\b/i,
  ];
  if (strongZero.some((re) => re.test(text))) return true;
  if (!ZERO_TESTS_PATTERNS.some((re) => re.test(text))) return false;
  return !reportsPositiveTests(text);
}

function tailOutput(text, maxChars = 2400) {
  const s = String(text || "");
  return s.length <= maxChars ? s : "...[truncated]...\n" + s.slice(-maxChars);
}

function redactSecrets(text) {
  return String(text || "")
    .replace(/(?:\b|(?<=\\[nrt]))\d{8,11}:[A-Za-z0-9_-]{30,50}\b/g, "[REDACTED]")
    .replace(/(?:\b|(?<=\\[nrt]))(sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|xai-[A-Za-z0-9_-]{20,})\b/g, "[REDACTED]")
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
    reviewModel: null,
    reviewPasses: null,
    reviewPolicy: null,
    ledger: null,
    acceptanceChecklist: null,
    verify: null,
    gateTimeoutMs: null,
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
    else if (a === "--review-passes") { opts.reviewPasses = argv[++i]; opts.review = true; }
    else if (a === "--review-policy") { opts.reviewPolicy = argv[++i]; }
    else if (a === "--ledger") opts.ledger = argv[++i];
    else if (a === "--acceptance-checklist") opts.acceptanceChecklist = argv[++i];
    else if (a === "--gate-timeout-ms") opts.gateTimeoutMs = Number(argv[++i]);
    else if (a === "--verify") {
      opts.verify = opts.verify || [];
      opts.verify.push(argv[++i]);
    }
  }
  return opts;
}

const REVIEW_LEAD_MODELS = { claude: "claude-sonnet-5-5", codex: "gpt-6.2-sol", grok: "grok-4.7" };

// Live blind review goes through bin/noodle dispatch (role lead = read-only /work),
// the same PodmanDispatcher path as every other agent: staged auth, ledger reservation,
// provider-specific CLI. The reviewer never starts its own container.
const DEFAULT_REVIEW_PASS_BUDGET_USD = 2;

function dispatchBlindReview({ worktree, prompt, cli, model, ledger, name, budgetUsd = DEFAULT_REVIEW_PASS_BUDGET_USD, runBudgetUsd = null }) {
  const bin = path.join(FACTORY_DIR, "bin", "noodle");
  if (!fs.existsSync(bin)) return { status: 1, stdout: "", stderr: "bin/noodle missing at " + bin };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-review-prompt-"));
  const promptFile = path.join(dir, "prompt.txt");
  fs.writeFileSync(promptFile, prompt, { mode: 0o600 });
  try {
    const env = { ...process.env, SF_FACTORY_DIR: FACTORY_DIR };
    if (ledger) env.SF_LEDGER = path.resolve(ledger);
    if (runBudgetUsd != null) env.SF_BUDGET_USD = String(runBudgetUsd);
    return spawnSync(bin, [
      "dispatch", "--role", "lead", "--provider", cli, "--model", model,
      "--worktree", worktree, "--prompt-file", promptFile, "--budget-usd", String(budgetUsd), "--name", name,
    ], { encoding: "utf8", timeout: 180000, maxBuffer: 10 * 1024 * 1024, env });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function computeDiff(repoRoot, worktreeRoot, baseSha = null) {
  if (baseSha) {
    // --cached includes staged changes when the factory commit did not land, unlike baseSha..HEAD.
    // Do not git add here: the driver already staged the worker's files, and adding again
    // would pull untracked build output (dist/) into the review diff.
    const gr = spawnSync("git", ["-C", worktreeRoot, "diff", "--cached", baseSha], { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
    if (gr.status === 0) return gr.stdout || "";
  }
  const r = spawnSync("diff", [
    "-ru", "-x", ".git", "-x", "node_modules", "-x", "secrets", "-x", "evidence", "-x", "bin", "-x", ".noodle", "-x", ".worktrees", "-x", "dist", "-x", "storybook-static", "-x", ".verify",
    repoRoot, worktreeRoot,
  ], { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
  return r.stdout || "";
}

function isExternalTarget(repoRoot) {
  return path.resolve(repoRoot) !== FACTORY_DIR;
}

function npmCacheDir() {
  const dir = path.resolve(process.env.SF_NPM_CACHE || path.join(os.homedir(), ".cache", "sf-npm"));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function playwrightCacheDir() {
  const dir = path.resolve(process.env.SF_PLAYWRIGHT_CACHE || path.join(os.homedir(), ".cache", "sf-playwright"));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readTargetChromiumRevisions(worktreeRoot) {
  const p = path.join(worktreeRoot, "node_modules", "playwright-core", "browsers.json");
  if (!fs.existsSync(p)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    const browsers = Array.isArray(data.browsers) ? data.browsers : [];
    const chrom = browsers.find((b) => b.name === "chromium");
    const shell = browsers.find((b) => b.name === "chromium-headless-shell");
    if (!chrom || !chrom.revision) return null;
    return { chromium: String(chrom.revision), headlessShell: shell && shell.revision ? String(shell.revision) : String(chrom.revision) };
  } catch {
    return null;
  }
}

function hasBakedBrowser(revs) {
  const check = spawnSync("podman", [
    "run", "--rm", "--userns", "keep-id", "--user", "1000:1000",
    "localhost/sf-factory:local",
    "sh", "-c", "test -d /ms-playwright/chromium-" + revs.chromium + " && test -d /ms-playwright/chromium_headless_shell-" + revs.headlessShell,
  ], { encoding: "utf8", timeout: 30000 });
  return check.status === 0;
}

export function ensureTargetBrowsers(repoRoot, worktreeRoot, outDir, ticketId, extra = {}) {
  if (!isExternalTarget(repoRoot)) return { ok: true, skipped: true, playwrightCacheDir: null };
  const revs = readTargetChromiumRevisions(worktreeRoot);
  if (!revs) return { ok: true, skipped: true, playwrightCacheDir: null };
  const cacheDir = playwrightCacheDir();
  const cachedChrom = fs.existsSync(path.join(cacheDir, "chromium-" + revs.chromium));
  const cachedShell = fs.existsSync(path.join(cacheDir, "chromium_headless_shell-" + revs.headlessShell));
  if (cachedChrom && cachedShell) {
    return { ok: true, skipped: true, playwrightCacheDir: cacheDir };
  }
  if (hasBakedBrowser(revs)) {
    return { ok: true, skipped: true, playwrightCacheDir: null };
  }
  const res = runGateContainer(worktreeRoot, outDir, "npx --no-install playwright install chromium", "pw", ticketId, {
    ...extra, external: true, playwrightCacheDir: cacheDir,
  });
  return { ...res, skipped: false, playwrightCacheDir: cacheDir };
}
export function ensureTargetDeps(repoRoot, worktreeRoot, outDir, ticketId, extra = {}) {
  if (!isExternalTarget(repoRoot)) return { ok: true, skipped: true };
  if (!fs.existsSync(path.join(worktreeRoot, "package-lock.json"))) return { ok: true, skipped: true };
  if (fs.existsSync(path.join(worktreeRoot, "node_modules", ".bin"))) return { ok: true, skipped: true };
  return runGateContainer(worktreeRoot, outDir, "npm ci --no-audit --no-fund", "deps", ticketId, { ...extra, external: true });
}

export function runGateContainer(worktreeRoot, outDir, cmd, idx, ticketId, extra = {}) {
  const external = Boolean(extra.external);
  const name = ("sf-ngate-" + idx + "-" + ticketId.replace(/[^a-zA-Z0-9_.-]/g, "-") + "-" + process.pid).slice(0, 56);
  const cacheDir = npmCacheDir();
  const mounts = [
    "-v", worktreeRoot + ":/work:Z",
    "-v", FACTORY_DIR + ":/sf-factory:ro,Z",
    "-v", outDir + ":/sf-evidence:Z",
    "-v", cacheDir + ":/sf-npm-cache:Z",
  ];
  const envFlags = [
    "-e", "SF_FACTORY_DIR=/sf-factory",
    "-e", "npm_config_cache=/sf-npm-cache",
  ];
  if (extra.playwrightCacheDir) {
    mounts.push("-v", extra.playwrightCacheDir + ":/ms-playwright-cache:Z");
    envFlags.push("-e", "PLAYWRIGHT_BROWSERS_PATH=/ms-playwright-cache");
  }
  if (!external) {
    envFlags.push("-e", "NODE_PATH=/sf-factory/node_modules");
    const nmPath = path.join(FACTORY_DIR, "node_modules");
    if (!fs.existsSync(path.join(worktreeRoot, "node_modules", ".bin")) && fs.existsSync(nmPath)) {
      fs.mkdirSync(path.join(worktreeRoot, "node_modules"), { recursive: true });
      mounts.push("-v", nmPath + ":/work/node_modules:ro,Z");
    }
  }
  const timeoutMs = resolveGateTimeoutMs(extra.timeoutMs);
  const r = spawnSync("podman", [
    "run", "--rm", "--name", name, "--network", "sf",
    "--userns", "keep-id", "--user", "1000:1000",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g",
    ...envFlags,
    ...mounts,
    "-w", "/work",
    "localhost/sf-factory:local",
    "sh", "-c", cmd,
  ], { encoding: "utf8", timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 });
  const timedOut = Boolean(r.error && r.error.code === "ETIMEDOUT");
  if (timedOut) {
    spawnSync("podman", ["rm", "-f", name], { encoding: "utf8", timeout: 15000 });
  }
  const rawOut = redactSecrets(((r.stdout || "") + "\n" + (r.stderr || "")).trim());
  return {
    cmd,
    ok: !timedOut && r.status === 0,
    code: timedOut ? 124 : (r.status ?? 1),
    timedOut,
    output: timedOut ? ("GATE TIMED OUT after " + timeoutMs + "ms" + (rawOut ? "\n" + rawOut : "")) : rawOut,
  };
}

// Persist the full redacted output of every gate step of this gate run under
// <out>/<ticket>/attempt-N/, so a failed attempt can be diagnosed later.
// Redaction runs on decoded JSON string values too, because in JSON text a
// newline is the two characters backslash-n and \\b does not match after it.
function redactDeep(text) {
  const raw = String(text ?? "");
  return raw.split(String.fromCharCode(10)).map((line) => {
    const t = line.trim();
    if (t.startsWith("{") || t.startsWith("[")) {
      try { return JSON.stringify(redactValue(JSON.parse(t))); } catch {}
    }
    return redactSecrets(line);
  }).join(String.fromCharCode(10));
}

function redactValue(v) {
  if (typeof v === "string") return redactSecrets(v);
  if (Array.isArray(v)) return v.map(redactValue);
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = redactValue(x);
    return o;
  }
  return v;
}

export function nextAttemptNumber(ticketOut) {
  let n = 0;
  if (fs.existsSync(ticketOut)) {
    for (const f of fs.readdirSync(ticketOut)) {
      const m = /^attempt-(\d+)$/.exec(f);
      if (m) n = Math.max(n, Number(m[1]));
    }
  }
  return n + 1;
}

function gateStepFileName(g, i) {
  const step = String(i + 1).padStart(2, "0") + "-" + redactDeep(String(g.cmd || "step")).replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return "gate-" + step + ".log";
}

export function writeGateStepLog(dir, g, i) {
  fs.mkdirSync(dir, { recursive: true });
  const head = "$ " + g.cmd + String.fromCharCode(10) + "exit " + g.code + " (" + (g.ok ? "PASS" : "FAIL") + ")" + String.fromCharCode(10, 10);
  fs.writeFileSync(path.join(dir, gateStepFileName(g, i)), redactDeep(head + String(g.output ?? "")) + String.fromCharCode(10));
}

function copyReviewFiles(ticketOut, dir, sinceMs) {
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(ticketOut)) {
    if (/^review-(pass-.*|round-1|callsites)\.txt$/.test(f) && fs.statSync(path.join(ticketOut, f)).mtimeMs >= sinceMs) {
      fs.copyFileSync(path.join(ticketOut, f), path.join(dir, f));
    }
  }
}

export async function runGates(opts) {
  const repoRoot = path.resolve(opts.repo);
  const worktreeRoot = path.resolve(opts.worktree);
  const outRoot = path.resolve(opts.outDir);
  const ticketOut = path.join(outRoot, opts.ticket);
  const gateRunStartMs = Date.now();
  const attemptNo = nextAttemptNumber(ticketOut);
  const attemptDir = path.join(ticketOut, "attempt-" + attemptNo);
  fs.mkdirSync(attemptDir, { recursive: true });
  const loggedResults = [];
  const logStep = (g) => {
    gateResults.push(g);
    loggedResults.push(g);
    writeGateStepLog(attemptDir, g, loggedResults.length - 1);
    return g;
  };
  fs.mkdirSync(ticketOut, { recursive: true });

  const diffText = computeDiff(repoRoot, worktreeRoot, opts.baseSha || null);
  const diffStats = countDiffStats(diffText);
  fs.writeFileSync(path.join(ticketOut, "worker.diff"), redactSecrets(diffText));

  const gateResults = [];
  let allPass = true;
  let lastFailure = "";

  if (Number.isFinite(opts.maxDiffLines) && opts.maxDiffLines > 0 && diffStats.total > opts.maxDiffLines) {
    const msg = "diff-budget: " + diffStats.total + " changed lines (+" + diffStats.added + "/-" + diffStats.removed + ") exceeds cap " + opts.maxDiffLines;
    logStep({ cmd: "diff-budget", ok: false, code: 1, output: msg });
    console.log("GATE [FAIL] diff-budget: " + msg);
    allPass = false;
    lastFailure = msg;
  }

  let envVerify = null;
  if ((!opts.verify || opts.verify.length === 0) && process.env.SF_VERIFY_CMDS) {
    try {
      const parsed = JSON.parse(process.env.SF_VERIFY_CMDS);
      if (Array.isArray(parsed) && parsed.length > 0) envVerify = parsed.map(String);
    } catch {}
  }
  const cmds = (opts.verify && opts.verify.length > 0) ? opts.verify : (envVerify || [
    "sh layers/4-codebase/check.sh",
    "sh layers/5-cleanup/check.sh",
    "node layers/6-proof/control.mjs --out /sf-evidence/layer2-gate",
  ]);

  const external = isExternalTarget(repoRoot);
  const gateTimeoutMs = resolveGateTimeoutMs(opts.gateTimeoutMs);
  if (allPass && external) {
    const depRes = ensureTargetDeps(repoRoot, worktreeRoot, outRoot, opts.ticket, { timeoutMs: gateTimeoutMs });
    if (!depRes.skipped) {
      logStep(depRes);
      console.log("GATE [" + (depRes.ok ? "PASS" : "FAIL") + "] target-npm-ci");
      if (!depRes.ok) {
        allPass = false;
        lastFailure = "target-npm-ci (exit " + depRes.code + "):\n" + tailOutput(depRes.output, 2400);
        console.log(tailOutput(depRes.output, 1200));
      }
    }
  }

  let pwCache = null;
  if (allPass && external) {
    const pwRes = ensureTargetBrowsers(repoRoot, worktreeRoot, outRoot, opts.ticket, { timeoutMs: gateTimeoutMs });
    pwCache = pwRes.playwrightCacheDir || null;
    if (!pwRes.skipped) {
      logStep(pwRes);
      console.log("GATE [" + (pwRes.ok ? "PASS" : "FAIL") + "] target-playwright-install");
      if (!pwRes.ok) {
        allPass = false;
        lastFailure = "target-playwright-install (exit " + pwRes.code + "):\n" + tailOutput(pwRes.output, 2400);
        console.log(tailOutput(pwRes.output, 1200));
      }
    }
  }

  for (let i = 0; allPass && i < cmds.length; i++) {
    const res = runGateContainer(worktreeRoot, outRoot, cmds[i], i, opts.ticket, { external, playwrightCacheDir: pwCache, timeoutMs: gateTimeoutMs });
    if (res.ok && reportsZeroTests(res.output)) {
      res.ok = false;
      res.zeroTests = true;
    }
    logStep(res);
    console.log("GATE [" + (res.ok ? "PASS" : "FAIL") + "] " + res.cmd + (res.zeroTests ? " (zero tests ran)" : ""));
    if (!res.ok) {
      allPass = false;
      lastFailure = res.cmd + (res.zeroTests ? " (zero tests ran; exit " : " (exit ") + res.code + "):\n" + tailOutput(res.output, 2400);
      console.log(tailOutput(res.output, 1200));
      break;
    }
  }

  let reviewSummary = null;
  let budgetStopped = false;
  if (allPass && (opts.review || opts.reviewFile)) {
    const passes = parseReviewPasses(opts.reviewPasses || process.env.SF_REVIEW_PASSES);
    const callSitesText = redactSecrets(collectCallSites(worktreeRoot, diffText).text);
    if (callSitesText) fs.writeFileSync(path.join(ticketOut, "review-callsites.txt"), callSitesText + "\n");
    const policy = loadReviewPolicy({ repoRoot, policyPath: opts.reviewPolicy });
    const reviewFiles = opts.reviewFile ? String(opts.reviewFile).split(",").map((x) => x.trim()).filter(Boolean) : [];
    const failFindings = [];
    const passResults = [];
    const ticketContract = {
      id: opts.ticket,
      outcome: opts.ticketOutcome || "Verify worktree diff",
      constraints: Array.isArray(opts.ticketConstraints) ? opts.ticketConstraints : [],
      files: Array.isArray(opts.ticketFiles) ? opts.ticketFiles : [],
    };
    for (let pi = 0; pi < passes.length; pi++) {
      const pass = passes[pi];
      let rev;
      if (reviewFiles.length > 0) {
        let fileForPass = reviewFiles[Math.min(pi, reviewFiles.length - 1)];
        const resolved = path.resolve(fileForPass);
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
          fileForPass = path.join(resolved, pass + ".txt");
        }
        rev = await runBlindReview({
          ticket: ticketContract,
          diffText,
          workerCopy: worktreeRoot,
          ticketOutDir: ticketOut,
          round: pi + 1,
          reviewFile: fileForPass,
          policy,
          redactSecrets,
        });
        fs.writeFileSync(path.join(ticketOut, "review-pass-" + pass + ".txt"), rev.raw || "");
      } else {
        let extra = callSitesText ? { callSites: callSitesText } : {};
        if (pass === "adversary") {
          const advCmd = cmds.join(" && ");
          const advRun = runGateContainer(worktreeRoot, outRoot, advCmd, "adv", opts.ticket, { external, playwrightCacheDir: pwCache, timeoutMs: gateTimeoutMs });
          extra = { verifyCode: advRun.code, verifyOutput: advRun.output };
          loggedResults.push(advRun);
          writeGateStepLog(attemptDir, { ...advRun, cmd: "adversary-verify: " + advCmd }, loggedResults.length - 1);
        }
        const cli = opts.reviewCli || "claude";
        const model = opts.reviewModel || REVIEW_LEAD_MODELS[cli] || REVIEW_LEAD_MODELS.claude;
        const prompt = pass === "default"
          ? buildBlindReviewPrompt(ticketContract, diffText, extra)
          : buildReviewPassPrompt(pass, ticketContract, diffText, extra);
        const reviewBudget = budgetBeforeDispatch(opts.ledger || DEFAULT_LEDGER, {
          runBudgetUsd: opts.runBudgetUsd ?? null,
          ticketId: opts.ticket,
          ticketBudgetUsd: opts.ticketBudgetUsd,
          requestedUsd: DEFAULT_REVIEW_PASS_BUDGET_USD,
        });
        if (!reviewBudget.ok) {
          console.error(reviewBudget.reason);
          logStep({ cmd: "blind-review (" + pass + ")", ok: false, code: 2, output: reviewBudget.reason });
          allPass = false;
          lastFailure = reviewBudget.reason;
          budgetStopped = true;
          break;
        }
        const rr = dispatchBlindReview({
          worktree: worktreeRoot,
          prompt,
          cli, model, ledger: opts.ledger, name: opts.ticket + "-review-" + pass,
          budgetUsd: reviewBudget.budgetUsd, runBudgetUsd: opts.runBudgetUsd ?? null,
        });
        const raw = redactSecrets((rr.stdout || "") + (rr.status !== 0 ? "\n" + (rr.stderr || "") : ""));
        fs.writeFileSync(path.join(ticketOut, "review-pass-" + pass + ".txt"), raw);
        if (pi === 0) fs.writeFileSync(path.join(ticketOut, "review-round-1.txt"), raw);
        const parsed = rr.status === 0
          ? parseReviewVerdict(raw, policy)
          : {
              verdict: "FAIL",
              ok: false,
              findings: ["reviewer dispatch failed (exit " + rr.status + "): " + raw.slice(0, 300)],
              structuredFindings: [],
              blocking: [{ category: "dispatch-error", severity: "critical", file: "", message: "reviewer dispatch failed (exit " + rr.status + "): " + raw.slice(0, 300) }],
              advisories: [],
              escalations: [],
            };
        rev = { ...parsed, raw };
      }
      for (const adv of rev.advisories || []) {
        console.log("ADVISORY [blind-review/" + pass + "] " + formatFinding(adv));
      }
      passResults.push({
        pass,
        verdict: rev.verdict,
        blocking: rev.blocking || [],
        advisories: rev.advisories || [],
        escalations: rev.escalations || [],
      });
      if (passes.length > 1) {
        console.log("GATE [" + (rev.ok ? "PASS" : rev.verdict) + "] blind-review (" + pass + "): " + (rev.ok ? "PASS" : rev.findings.join(" | ")));
      }
      if (!rev.ok) {
        failFindings.push("[" + pass + "] " + rev.findings.join(" | "));
      }
    }
    reviewSummary = summarizeReviewPasses(passResults, policy);
    const overallVerdict = reviewSummary.verdict;
    const allAdvisories = reviewSummary.advisories;
    fs.writeFileSync(path.join(ticketOut, "review-findings.json"), JSON.stringify(reviewSummary, null, 2) + "\n");
    const reviewOk = overallVerdict === "PASS";
    logStep({ cmd: "blind-review", ok: reviewOk, code: reviewOk ? 0 : 1, output: reviewOk ? "PASS (" + passes.join(",") + ")" : failFindings.join(" | ") });
    console.log("GATE [" + (reviewOk ? "PASS" : overallVerdict) + "] blind-review: " + (reviewOk ? "PASS" + (allAdvisories.length > 0 ? " (" + allAdvisories.length + " advisory)" : "") : failFindings.join(" | ")));
    if (!reviewOk) {
      allPass = false;
      lastFailure = "blind-review " + overallVerdict + ": " + failFindings.join("; ");
    }
  }

  if (allPass && opts.acceptanceChecklist) {
    const items = parseChecklist(fs.readFileSync(path.resolve(opts.acceptanceChecklist), "utf8"));
    let accIdx = 0;
    const acc = checkAcceptance(worktreeRoot, items, {
      timeoutMs: gateTimeoutMs,
      runCommand: (cmd, timeoutMs) => {
        const accRun = runGateContainer(worktreeRoot, outRoot, cmd, "acc" + (++accIdx), opts.ticket, { external, playwrightCacheDir: pwCache, timeoutMs });
        loggedResults.push(accRun);
        writeGateStepLog(attemptDir, { ...accRun, cmd: "acceptance: " + cmd }, loggedResults.length - 1);
        return accRun;
      },
    });
    const accItems = Array.isArray(acc) ? acc : [];
    const accMissing = accItems.filter((r) => !r.ok);
    const ok = accMissing.length === 0;
    logStep({ cmd: "spec-acceptance", ok, code: ok ? 0 : 1, output: ok ? "PASS" : accMissing.map((m) => m.id + ": " + m.reason).join(" | ") });
    console.log("ACCEPTANCE: " + (ok ? "PASS " + accItems.length + "/" + accItems.length : "FAIL " + accMissing.length + "/" + accItems.length + " missing: " + accMissing.map((m) => m.id).join(", ")));
    if (!ok) {
      allPass = false;
      lastFailure = "spec-acceptance missing: " + accMissing.map((m) => m.id).join(", ");
    }
  }

  const isScopeEscalation = !allPass && reviewSummary && reviewSummary.verdict === "SCOPE_ESCALATION";
  const result = {
    ticketId: opts.ticket,
    status: allPass ? "done" : (budgetStopped ? "budget_stop" : (isScopeEscalation ? "scope_escalation" : "rejected")),
    diffStats,
    gates: gateResults.map(({ cmd, ok, code }) => ({ cmd, ok, code })),
    ...(reviewSummary ? { review: { verdict: reviewSummary.verdict, blocking: reviewSummary.blocking, advisories: reviewSummary.advisories, escalations: reviewSummary.escalations } } : {}),
    ...(allPass ? {} : { failure: redactSecrets(lastFailure) }),
    verifiedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(ticketOut, "result.json"), JSON.stringify(result, null, 2) + "\n");
  copyReviewFiles(ticketOut, attemptDir, gateRunStartMs);
  console.log("GATE LOGS: " + attemptDir);

  if (!allPass) {
    const parkReason = isScopeEscalation ? "scope_escalation" : "gate_failed";
    const parkDir = parkTicket(outRoot, { id: opts.ticket }, {
      reason: parkReason,
      diffText: redactSecrets(diffText),
      diffStats,
      failedGate: lastFailure,
    });
    if (isScopeEscalation) {
      console.error("GATE STATUS: SCOPE_ESCALATION " + opts.ticket + " (parked for owner decision: " + parkDir + ")");
    } else {
      console.error("GATE STATUS: REJECTED " + opts.ticket + " (parked: " + parkDir + ")");
    }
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
