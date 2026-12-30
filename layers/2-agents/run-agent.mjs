#!/usr/bin/env node
// Runs claude, codex, or grok inside the container with isolated /tmp auth copies,
// enforcing the budget ledger before starting and recording usage afterward.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { checkBudget, recordRun, DEFAULT_LEDGER } from "./ledger.mjs";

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
    timeoutMs: 180000,
    allowWrite: false,
    readOnlyTools: false,
    noLedgerWrite: false,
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
    else if (a === "--budget-usd") opts.budgetUsd = Number(argv[++i]);
    else if (a === "--timeout-ms") opts.timeoutMs = Number(argv[++i]);
    else if (a === "--allow-write") opts.allowWrite = true;
    else if (a === "--read-only-tools") opts.readOnlyTools = true;
    else if (a === "--no-ledger-write") opts.noLedgerWrite = true;
  }
  return opts;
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
const budget = checkBudget(opts.ledger, opts.budgetUsd);
if (!budget.ok) {
  console.error("BUDGET BLOCKED: " + budget.reason);
  process.exit(2);
}

const tmp = fs.mkdtempSync("/tmp/sf-run-");
let exitCode = 1;
let out = "";
let err = "";
let tokens = 0;
let estUsd = undefined;
try {
  const env = { ...process.env, HOME: tmp };
  let cmd = opts.cli;
  let args = [];
  if (opts.cli === "claude") {
    const cdir = path.join(tmp, ".claude");
    fs.mkdirSync(cdir, { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(opts.secretsDir, "claude/.credentials.json"), path.join(cdir, ".credentials.json"));
    fs.chmodSync(path.join(cdir, ".credentials.json"), 0o600);
    env.CLAUDE_CONFIG_DIR = cdir;
    const model = opts.model || "claude-haiku-5-5";
    opts.model = model;
    args = ["-p", "--model", model, "--no-session-persistence", "--output-format", "json"];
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
  } else {
    throw new Error("Unknown cli: " + opts.cli);
  }

  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env,
    encoding: "utf8",
    timeout: opts.timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  exitCode = res.status ?? (res.signal ? 124 : 1);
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
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (!opts.noLedgerWrite) {
  recordRun({
    cli: opts.cli,
    model: opts.model,
    role: opts.role,
    ticket: opts.ticket,
    tokens,
    estUsd,
    exitCode,
  }, opts.ledger);
}
process.exit(exitCode);
