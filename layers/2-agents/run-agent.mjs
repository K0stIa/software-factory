#!/usr/bin/env node
// Runs claude, codex, or grok inside the container with isolated /tmp auth copies,
// enforcing atomic budget reservation before starting and recording usage afterward.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { checkBudget, reserveBudget, claimForkReservation, releaseReservation, recordRun, DEFAULT_LEDGER } from "./ledger.mjs";

const ALLOWED_CLIS = new Set(["claude", "codex", "grok"]);
const SENSITIVE_ENV_RE = /(TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|CREDENTIALS)/i;

function parsePositiveNumber(name, raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error("Invalid " + name + ": expected positive number, got " + JSON.stringify(raw));
  }
  return n;
}

function parseArgs(argv) {
  const opts = {
    cli: "claude",
    model: "",
    role: "adhoc",
    ticket: null,
    prompt: "",
    cwd: process.cwd(),
    secretsDir: "/work/secrets",
    ledger: DEFAULT_LEDGER,
    budgetUsd: null,
    estUsd: 0.05,
    maxBudgetUsd: null,
    timeoutMs: 180000,
    allowWrite: false,
    readOnlyTools: false,
    noLedgerWrite: false,
    fork: null,
    forkRun: null,
    reservation: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--cli") opts.cli = argv[++i];
    else if (a === "--model") opts.model = argv[++i];
    else if (a === "--role") opts.role = argv[++i];
    else if (a === "--ticket") opts.ticket = argv[++i];
    else if (a === "--prompt") opts.prompt = argv[++i];
    else if (a === "--prompt-file") opts.prompt = fs.readFileSync(argv[++i], "utf8");
    else if (a === "--cwd") opts.cwd = argv[++i];
    else if (a === "--secrets") opts.secretsDir = argv[++i];
    else if (a === "--ledger") opts.ledger = argv[++i];
    else if (a === "--budget-usd") opts.budgetUsd = parsePositiveNumber("--budget-usd", argv[++i]);
    else if (a === "--est-usd") opts.estUsd = parsePositiveNumber("--est-usd", argv[++i]);
    else if (a === "--max-budget-usd") opts.maxBudgetUsd = parsePositiveNumber("--max-budget-usd", argv[++i]);
    else if (a === "--timeout-ms") opts.timeoutMs = parsePositiveNumber("--timeout-ms", argv[++i]);
    else if (a === "--allow-write") opts.allowWrite = true;
    else if (a === "--read-only-tools") opts.readOnlyTools = true;
    else if (a === "--no-ledger-write") opts.noLedgerWrite = true;
    else if (a === "--fork") opts.fork = argv[++i];
    else if (a === "--fork-run") opts.forkRun = argv[++i];
    else if (a === "--reservation") opts.reservation = argv[++i];
  }
  if (!ALLOWED_CLIS.has(opts.cli)) {
    throw new Error("Unknown --cli: " + opts.cli + " (allowed: " + Array.from(ALLOWED_CLIS).join(", ") + ")");
  }
  return opts;
}

function sanitizeEnv(baseEnv, homeDir) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (SENSITIVE_ENV_RE.test(k)) continue;
    clean[k] = v;
  }
  clean.HOME = homeDir;
  return clean;
}

function parseCodexTokens(stdout, stderr) {
  const text = (stdout || "") + "\n" + (stderr || "");
  const m = text.match(/tokens used\s*\n\s*([0-9,]+)/i);
  if (m) return Number(m[1].replace(/,/g, ""));
  return 0;
}

function parseClaudeJson(stdout) {
  const raw = (stdout || "").trim();
  if (!raw) return null;
  const lines = raw.split("\n").reverse();
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith("{") && t.endsWith("}")) {
      try {
        const obj = JSON.parse(t);
        if (obj && (typeof obj.result === "string" || typeof obj.total_cost_usd === "number")) {
          const u = obj.usage || {};
          const tokens = Number(u.input_tokens || 0)
            + Number(u.output_tokens || 0)
            + Number(u.cache_creation_input_tokens || 0)
            + Number(u.cache_read_input_tokens || 0);
          const estUsd = typeof obj.total_cost_usd === "number" ? obj.total_cost_usd : undefined;
          return { text: obj.result ?? "", tokens, estUsd };
        }
      } catch {
        // try next line
      }
    }
  }
  return null;
}

const opts = parseArgs(process.argv);
let reservationId = null;
let remainingUsd = null;

if (opts.noLedgerWrite) {
  const budget = checkBudget(opts.ledger, opts.budgetUsd, opts.estUsd);
  if (!budget.ok) {
    console.error("BUDGET BLOCKED: " + budget.reason);
    process.exit(2);
  }
  remainingUsd = Math.max(0.01, budget.summary.budgetUsd - budget.summary.totalUsd);
} else {
  const resv = opts.reservation ? claimForkReservation(opts.ledger, opts.reservation, opts.budgetUsd) : reserveBudget(opts.ledger, {
    estUsd: opts.estUsd,
    budgetUsd: opts.budgetUsd,
    cli: opts.cli,
    model: opts.model,
    role: opts.role,
    ticket: opts.ticket,
  });
  if (!resv.ok) {
    console.error("BUDGET BLOCKED: " + resv.reason);
    process.exit(2);
  }
  reservationId = resv.id;
  remainingUsd = opts.reservation
    ? resv.estUsd
    : Math.max(0.01, resv.summary.budgetUsd - (resv.summary.totalUsd - opts.estUsd));
}

const tmp = fs.mkdtempSync("/tmp/sf-run-");
let exitCode = 1;
let out = "";
let err = "";
let tokens = 0;
let estUsd = undefined;
let timedOut = false;
try {
  const env = sanitizeEnv(process.env, tmp);
  const cmd = opts.cli;
  let args = [];
  if (opts.cli === "claude") {
    const cdir = path.join(tmp, ".claude");
    fs.mkdirSync(cdir, { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(opts.secretsDir, "claude/.credentials.json"), path.join(cdir, ".credentials.json"));
    fs.chmodSync(path.join(cdir, ".credentials.json"), 0o600);
    env.CLAUDE_CONFIG_DIR = cdir;
    const model = opts.model || "claude-haiku-5-5";
    opts.model = model;
    const runCapUsd = opts.maxBudgetUsd != null
      ? Math.min(opts.maxBudgetUsd, remainingUsd)
      : remainingUsd;
    args = [
      "-p",
      "--model", model,
      "--no-session-persistence",
      "--output-format", "json",
      "--max-budget-usd", runCapUsd.toFixed(2),
    ];
    if (opts.allowWrite) {
      args.push("--permission-mode", "bypassPermissions");
    } else if (opts.readOnlyTools) {
      args.push("--permission-mode", "bypassPermissions", "--tools", "Read,Glob,Grep");
    } else {
      args.push("--tools", "");
    }
    args.push("--", opts.prompt);
  } else if (opts.cli === "codex") {
    const xdir = path.join(tmp, ".codex");
    fs.mkdirSync(xdir, { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(opts.secretsDir, "codex/auth.json"), path.join(xdir, "auth.json"));
    fs.chmodSync(path.join(xdir, "auth.json"), 0o600);
    env.CODEX_HOME = xdir;
    const model = opts.model || "gpt-6-luna";
    opts.model = model;
    args = ["exec", "--skip-git-repo-check", "--model", model];
    if (opts.allowWrite) args.push("--full-auto");
    else args.push("--sandbox", "read-only");
    args.push("--", opts.prompt);
  } else if (opts.cli === "grok") {
    const gdir = path.join(tmp, ".grok");
    fs.mkdirSync(gdir, { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(opts.secretsDir, "grok/auth.json"), path.join(gdir, "auth.json"));
    fs.chmodSync(path.join(gdir, "auth.json"), 0o600);
    const model = opts.model || "grok-4.7";
    opts.model = model;
    args = ["-p", "-m", model, "--no-memory"];
    if (opts.allowWrite) args.push("--always-approve");
    else args.push("--tools", "");
    args.push("--", opts.prompt);
  }

  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env,
    encoding: "utf8",
    timeout: opts.timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  timedOut = res.error?.code === "ETIMEDOUT";
  exitCode = res.status ?? (timedOut || res.signal ? 124 : 1);
  out = res.stdout || "";
  err = res.stderr || "";
  if (opts.cli === "claude") {
    const parsed = parseClaudeJson(out);
    if (parsed) {
      tokens = parsed.tokens;
      estUsd = parsed.estUsd;
      if (parsed.text) process.stdout.write(parsed.text + (parsed.text.endsWith("\n") ? "" : "\n"));
    } else if (out) {
      process.stdout.write(out);
    }
  } else {
    tokens = parseCodexTokens(out, err);
    if (out) process.stdout.write(out);
  }
  if (err) process.stderr.write(err);
  if (res.error) {
    process.stderr.write("SPAWN ERROR: " + res.error.message + "\n");
  }
  if (timedOut && estUsd === undefined) {
    estUsd = Math.max(opts.estUsd, 0.05);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
  if (!opts.noLedgerWrite) {
    recordRun({
      cli: opts.cli,
      model: opts.model,
      role: opts.role,
      ticket: opts.ticket,
      tokens,
      estUsd,
      exitCode,
      timedOut,
      fork: opts.fork,
      forkRun: opts.forkRun,
    }, opts.ledger, reservationId);
  } else {
    releaseReservation(opts.ledger, reservationId);
  }
}
process.exit(exitCode);
