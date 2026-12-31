#!/usr/bin/env node
// Behavioral proof: retries stop before the ticket cap or the run cap is exceeded
// by more than one in-flight call, and a budget refusal is parked with reason budget.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { markLedgerRun, spendForTicket } from "./ledger.mjs";

const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-budget-stop-"));

const fake = [
  "#!/usr/bin/env node",
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { spawnSync } from 'node:child_process';",
  "const args = process.argv.slice(2);",
  "const cwd = process.cwd();",
  "if (args[0] === '--version') { console.log('fake-noodle'); process.exit(0); }",
  "if (args[0] === 'worktree' && args[1] === 'create') {",
  "  const name = args[2];",
  "  const dir = path.join(cwd, '.worktrees', name);",
  "  fs.mkdirSync(path.dirname(dir), { recursive: true });",
  "  const r = spawnSync('git', ['-C', cwd, 'worktree', 'add', '--detach', dir, 'HEAD'], { encoding: 'utf8' });",
  "  if (r.status !== 0) { process.stderr.write(r.stderr || r.stdout || 'worktree add failed'); process.exit(1); }",
  "  process.exit(0);",
  "}",
  "if (args[0] === 'worktree' && args[1] === 'merge') process.exit(0);",
  "if (args[0] === 'worktree' && args[1] === 'cleanup') {",
  "  const name = args[2];",
  "  spawnSync('git', ['-C', cwd, 'worktree', 'remove', '--force', path.join(cwd, '.worktrees', name)], { encoding: 'utf8' });",
  "  process.exit(0);",
  "}",
  "if (args[0] === 'dispatch') {",
  "  const name = args[args.indexOf('--name') + 1];",
  "  const role = args[args.indexOf('--role') + 1];",
  "  const worktree = args[args.indexOf('--worktree') + 1];",
  "  const ledger = process.env.SF_LEDGER;",
  "  const cost = role === 'worker' ? 0.6 : 0.1;",
  "  fs.appendFileSync(ledger, JSON.stringify({ ts: new Date().toISOString(), cli: 'fake', model: 'fake', role, ticket: name, tokens: 1, estUsd: cost, exitCode: 0 }) + '\\n');",
  "  if (role === 'worker') fs.writeFileSync(path.join(worktree, 'changed.txt'), String(Date.now()) + '\\n');",
  "  const bIdx = args.indexOf('--budget-usd');",
  "  const reqBudget = bIdx >= 0 ? Number(args[bIdx + 1]) : null;",
  "  fs.appendFileSync(ledger + '.budgets', JSON.stringify({ name, role, reqBudget }) + '\\n');",
  "  process.stdout.write(name.includes('-review-') ? JSON.stringify({ findings: [] }) + '\\n' : 'fake dispatch ' + name + '\\n');",
  "  process.exit(0);",
  "}",
  "process.stderr.write('fake noodle: unknown ' + args.join(' '));",
  "process.exit(1);",
  "",
].join("\n");

function copyFactory(dest) {
  fs.mkdirSync(path.join(dest, "layers", "2-agents"), { recursive: true });
  fs.mkdirSync(path.join(dest, "bin"), { recursive: true });
  for (const name of fs.readdirSync(SELF_DIR)) {
    const src = path.join(SELF_DIR, name);
    if (fs.statSync(src).isFile() && (name.endsWith(".mjs") || name.endsWith(".json"))) {
      fs.copyFileSync(src, path.join(dest, "layers", "2-agents", name));
    }
  }
  fs.writeFileSync(path.join(dest, "bin", "noodle"), fake, { mode: 0o755 });
}

function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  spawnSync("git", ["init", "-q", dir]);
  spawnSync("git", ["-C", dir, "config", "user.email", "sf@localhost"]);
  spawnSync("git", ["-C", dir, "config", "user.name", "sf"]);
  fs.writeFileSync(path.join(dir, "README"), "base\n");
  spawnSync("git", ["-C", dir, "add", "-A"]);
  spawnSync("git", ["-C", dir, "commit", "-qm", "base"]);
}

function spend(ledger) {
  if (!fs.existsSync(ledger)) return { total: 0, ticket: 0 };
  const rows = fs.readFileSync(ledger, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const total = rows.reduce((s, r) => s + Number(r.estUsd || 0), 0);
  const ticket = rows.filter((r) => String(r.ticket || "").includes("t-budget")).reduce((s, r) => s + Number(r.estUsd || 0), 0);
  return { total, ticket };
}

function runCase(factory, name, { ticketBudget, runBudget, retries, preloadUsd = 0 }) {
  const repo = path.join(tmp, name, "repo");
  const out = path.join(tmp, name, "out");
  const ledger = path.join(tmp, name, "ledger.jsonl");
  const queue = path.join(tmp, name, "queue");
  fs.mkdirSync(queue, { recursive: true });
  makeRepo(repo);
  if (preloadUsd > 0) {
    fs.writeFileSync(ledger, JSON.stringify({ ts: new Date().toISOString(), role: "execute", ticket: "prior", estUsd: preloadUsd }) + "\n");
  }
  fs.writeFileSync(path.join(queue, "t-budget.json"), JSON.stringify({
    id: "t-budget",
    outcome: "change a file",
    constraints: ["minimal"],
    verify: ["sh -c 'n=$(cat .sf-n 2>/dev/null || echo 0); n=$((n+1)); echo $n > .sf-n; echo fail-$n; exit 1'"],
    budgetUsd: ticketBudget,
  }));
  const env = { ...process.env };
  delete env.SF_BUDGET_USD;
  const r = spawnSync("node", [
    path.join(factory, "layers", "2-agents", "noodle-run.mjs"),
    "--mode", "run", "--repo", repo, "--queue", queue, "--out", out,
    "--ledger", ledger, "--budget-usd", String(runBudget), "--retries", String(retries),
  ], { encoding: "utf8", timeout: 180000, env });
  const text = (r.stdout || "") + (r.stderr || "");
  return { code: r.status, text, out, ledger, ...spend(ledger) };
}

try {
  const fixed = path.join(tmp, "fixed");
  copyFactory(fixed);

  const ticketCase = runCase(fixed, "ticket", { ticketBudget: 1, runBudget: 20, retries: 2 });
  assert.match(ticketCase.text, /BUDGET STOP/, "ticket-cap retries must stop with BUDGET STOP:\n" + ticketCase.text);
  assert.ok(ticketCase.ticket <= 1 + 0.6 + 1e-9, "ticket spend must stay within ticket cap plus one in-flight call, got " + ticketCase.ticket + "\n" + ticketCase.text);
  console.log("  PASS ticket cap: retries stopped, ticket spend $" + ticketCase.ticket.toFixed(2) + " <= $1.60");

  const runResult = runCase(fixed, "run", { ticketBudget: 0.8, runBudget: 1, retries: 2 });
  assert.match(runResult.text, /BUDGET STOP/, "run-cap retries must stop with BUDGET STOP:\n" + runResult.text);
  assert.ok(runResult.total <= 1 + 0.6 + 1e-9, "run spend must stay within run cap plus one in-flight call, got " + runResult.total + "\n" + runResult.text);
  console.log("  PASS run cap: retries stopped, run spend $" + runResult.total.toFixed(2) + " <= $1.60");

  const refused = runCase(fixed, "refused", { ticketBudget: 1, runBudget: 1, retries: 0, preloadUsd: 1 });
  const notes = path.join(refused.out, "parked", "t-budget", "NOTES.md");
  assert.ok(fs.existsSync(notes), "budget refusal must write parked notes:\n" + refused.text);
  const noteText = fs.readFileSync(notes, "utf8");
  assert.match(noteText, /Reason: budget/, "parked reason must be budget, got:\n" + noteText);
  console.log("  PASS budget refusal parked with reason budget");

  const mutant = path.join(tmp, "mutant");
  copyFactory(mutant);
  const runPath = path.join(mutant, "layers", "2-agents", "noodle-run.mjs");
  const src = fs.readFileSync(runPath, "utf8");
  const mut = src.replace(
    "function allowDispatch(ticket, opts, requestedUsd, ignoreReservations = false, forks = 1, shareCount = 1) {",
    "function allowDispatch(ticket, opts, requestedUsd, ignoreReservations = false, forks = 1, shareCount = 1) { return requestedUsd;",
  );
  assert.notEqual(mut, src, "mutant must disable the pre-dispatch budget check");
  fs.writeFileSync(runPath, mut);
  const mTicket = runCase(mutant, "mut-ticket", { ticketBudget: 1, runBudget: 20, retries: 2 });
  assert.ok(mTicket.ticket > 1 + 0.6, "without the check, retries must exceed the ticket cap by more than one call, got " + mTicket.ticket + "\n" + mTicket.text);
  assert.doesNotMatch(mTicket.text, /BUDGET STOP/);
  console.log("  CAUGHT mutant retry-ticket-cap: without the pre-dispatch check, ticket spend $" + mTicket.ticket.toFixed(2) + " > $1.60");

  const mRun = runCase(mutant, "mut-run", { ticketBudget: 0.8, runBudget: 1, retries: 2 });
  assert.ok(mRun.total > 1 + 0.6, "without the check, retries must exceed the run cap by more than one call, got " + mRun.total + "\n" + mRun.text);
  console.log("  CAUGHT mutant retry-run-cap: without the pre-dispatch check, run spend $" + mRun.total.toFixed(2) + " > $1.60");

  const scopeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-budget-scope-"));
  const scopeLedger = path.join(scopeDir, "ledger.jsonl");
  fs.writeFileSync(scopeLedger, JSON.stringify({ ticket: "followup-acceptance-1", estUsd: 4.1 }) + "\n");
  markLedgerRun(scopeLedger, false);
  assert.equal(spendForTicket(scopeLedger, "followup-acceptance-1"), 0, "a new run must not count ticket spend from an earlier run");
  fs.appendFileSync(scopeLedger, JSON.stringify({ ticket: "followup-acceptance-1", estUsd: 0.4 }) + "\n");
  markLedgerRun(scopeLedger, true);
  assert.equal(spendForTicket(scopeLedger, "followup-acceptance-1"), 0.4, "--resume must keep spend from the current run");
  console.log("  PASS ticket spend is scoped to the current run and survives --resume");
  const ledgerSrc = fs.readFileSync(path.join(SELF_DIR, "ledger.mjs"), "utf8");
  const ledgerMut = ledgerSrc.replace('if (rows[i] && rows[i].kind === "run-start") start = i + 1;', 'if (false) start = i + 1;');
  assert.notEqual(ledgerMut, ledgerSrc, "scope mutant replacement must apply");
  const mutLedgerPath = path.join(scopeDir, "ledger.mjs");
  fs.writeFileSync(mutLedgerPath, ledgerMut);
  const mutLedger = await import(mutLedgerPath);
  assert.equal(mutLedger.spendForTicket(scopeLedger, "followup-acceptance-1"), 4.5, "mutant without run scoping must count earlier spend");
  console.log("  CAUGHT mutant cross-run-ticket-spend: without run scoping, earlier spend $4.10 is counted again");
  fs.rmSync(scopeDir, { recursive: true, force: true });

  // Live review pass must request up to $2 (bounded by remaining budget), not a hardcoded $0.50 cap
  // that aborts opus/adversary reviews mid-pass.
  const revDir = path.join(tmp, "rev-budget");
  const revRepo = path.join(revDir, "repo");
  const revOut = path.join(revDir, "out");
  makeRepo(revRepo);
  fs.writeFileSync(path.join(revRepo, "a.txt"), "changed\n");
  const runGateReview = (factoryDir, outSub) => {
    const l = path.join(revDir, outSub + ".jsonl");
    const env = { ...process.env };
    delete env.SF_BUDGET_USD;
    const r = spawnSync("node", [
      path.join(factoryDir, "layers", "2-agents", "noodle-gate.mjs"),
      "--repo", revRepo, "--worktree", revRepo, "--ticket", "t-rev",
      "--out", path.join(revOut, outSub), "--verify", "true",
      "--review", "--ledger", l,
    ], { encoding: "utf8", timeout: 120000, env });
    const budgets = fs.readFileSync(l + ".budgets", "utf8").trim().split("\n").map((line) => JSON.parse(line));
    return { code: r.status, text: (r.stdout || "") + (r.stderr || ""), budgets };
  };
  const revOk = runGateReview(fixed, "ok");
  assert.equal(revOk.code, 0, "gate with fake reviewer must pass:\n" + revOk.text);
  assert.ok(revOk.budgets.length > 0 && revOk.budgets[0].reqBudget >= 2, "review pass must request >= $2 when budget allows, got " + JSON.stringify(revOk.budgets));
  console.log("  PASS review pass budget cap: requested $" + revOk.budgets[0].reqBudget.toFixed(2) + " (>= $2.00)");

  const revMut = path.join(tmp, "rev-mut");
  copyFactory(revMut);
  const gatePath = path.join(revMut, "layers", "2-agents", "noodle-gate.mjs");
  const gateSrc = fs.readFileSync(gatePath, "utf8");
  const gateMut = gateSrc.replace("const DEFAULT_REVIEW_PASS_BUDGET_USD = 2;", "const DEFAULT_REVIEW_PASS_BUDGET_USD = 0.5;");
  assert.notEqual(gateMut, gateSrc, "review budget mutant must apply");
  fs.writeFileSync(gatePath, gateMut);
  const revBad = runGateReview(revMut, "mut");
  assert.ok(revBad.budgets[0].reqBudget < 1, "mutant must revert review cap below $1, got " + JSON.stringify(revBad.budgets));
  console.log("  CAUGHT mutant review-pass-budget-cap: without raising the cap, review pass only requests $" + revBad.budgets[0].reqBudget.toFixed(2));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
