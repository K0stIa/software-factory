#!/usr/bin/env node
// Proves D1b agent wrappers (bin/sf-agent-bin/{claude,codex}, sf-sandbox.mjs, sf-agent-wrapper.mjs)
// and ledger stale-lock / multi-process claim invariants.
// Covers I1–I5, N2 (raw-log redaction), live Podman container execution, SIGKILL watchdog, and 24 mutants.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const SANDBOX_SRC_PATH = path.join(REPO, "layers/2-agents/sf-sandbox.mjs");
const WRAPPER_SRC_PATH = path.join(REPO, "layers/2-agents/sf-agent-wrapper.mjs");
const LEDGER_SRC_PATH = path.join(REPO, "layers/2-agents/ledger.mjs");
const FAST = process.argv.includes("--fast");

const sandboxSrc = fs.readFileSync(SANDBOX_SRC_PATH, "utf8");
const wrapperSrc = fs.readFileSync(WRAPPER_SRC_PATH, "utf8");
const ledgerSrc = fs.readFileSync(LEDGER_SRC_PATH, "utf8");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "prove-agent-wrappers-"));
let seq = 0;

function mkDir(name) {
  const d = path.join(root, name + "-" + (++seq));
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function makeGitFixture() {
  const base = mkDir("git");
  const primary = path.join(base, "primary");
  const linked = path.join(base, "wt-1");
  fs.mkdirSync(primary, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const run = (args, cwd) => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + r.stderr);
  };
  run(["init", "-q"], primary);
  fs.writeFileSync(path.join(primary, "README.md"), "hi\n");
  fs.mkdirSync(path.join(primary, "secrets"), { recursive: true });
  fs.writeFileSync(path.join(primary, "secrets", "secret.txt"), "topsecret\n");
  run(["add", "README.md"], primary);
  run(["commit", "-q", "-m", "init"], primary);
  run(["worktree", "add", "-q", "-b", "wt1", linked], primary);
  return { primary, linked };
}

async function loadModules({ sSrc = sandboxSrc, wSrc = wrapperSrc } = {}) {
  const dir = mkDir("mod");
  const aDir = path.join(dir, "layers", "2-agents");
  fs.mkdirSync(aDir, { recursive: true });
  fs.copyFileSync(LEDGER_SRC_PATH, path.join(aDir, "ledger.mjs"));
  const sp = path.join(aDir, "sf-sandbox.mjs");
  const wp = path.join(aDir, "sf-agent-wrapper.mjs");
  fs.writeFileSync(sp, sSrc);
  fs.writeFileSync(wp, wSrc);
  const s = await import(pathToFileURL(sp).href + "?v=" + (++seq));
  const w = await import(pathToFileURL(wp).href + "?v=" + seq);
  return { s, w, wp, sp };
}

function fakePodmanFactory({ stdoutLines = [], stderrText = "", exitCode = 0, delayMs = 0, capture = [] }) {
  return (args) => {
    capture.push(args);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setTimeout(() => {
      for (const line of stdoutLines) child.stdout.write(line + "\n");
      if (stderrText) child.stderr.write(stderrText);
      child.stdout.end();
      child.stderr.end();
      child.emit("close", exitCode, null);
    }, delayMs);
    return child;
  };
}

function makeCaptureStream() {
  let buf = "";
  return {
    write(chunk) { buf += String(chunk); },
    on() {},
    text() { return buf; },
  };
}

const gitFix = makeGitFixture();

const checks = {
  async wrapperBinaries() {
    for (const name of ["claude", "codex"]) {
      const p = path.join(REPO, "bin/sf-agent-bin", name);
      assert.equal(fs.existsSync(p), true, name + " wrapper must exist");
      fs.accessSync(p, fs.constants.X_OK);
      const ig = spawnSync("git", ["check-ignore", p], { cwd: REPO, encoding: "utf8" });
      assert.notEqual(ig.status, 0, name + " wrapper must not be gitignored");
    }
  },

  async i5ReadOnlyMatrix({ s, w }) {
    assert.equal(s.isLinkedGitWorktree(gitFix.primary), false, "primary checkout is not a linked worktree");
    assert.equal(s.isLinkedGitWorktree(gitFix.linked), true, "linked worktree must be detected");

    // Fail-closed matrix
    assert.equal(s.resolveReadOnly({ argv: ["--version"], worktree: gitFix.linked, sessionId: "001-0-execute-20270101-101010-abcd1234" }), true, "meta command must be RO");
    assert.equal(s.resolveReadOnly({ argv: ["-p", "hi"], worktree: gitFix.primary, sessionId: "001-0-execute-20270101-101010-abcd1234" }), true, "primary checkout must be RO");
    assert.equal(s.resolveReadOnly({ argv: ["-p", "hi"], worktree: gitFix.linked, readonlyEnv: "1", sessionId: "001-0-execute-20270101-101010-abcd1234" }), true, "SF_READONLY=1 must force RO");
    assert.equal(s.resolveReadOnly({ argv: ["-p", "hi"], worktree: gitFix.linked, readonlyEnv: "0", sessionId: "schedule-20270101-101010-abcd1234" }), true, "schedule session must stay RO");
    assert.equal(s.resolveReadOnly({ argv: ["-p", "hi"], worktree: gitFix.linked, readonlyEnv: "0", sessionId: "001-fix-auth-0-review-20270101-101010-abcd1234" }), true, "review session must stay RO");
    assert.equal(s.resolveReadOnly({ argv: ["-p", "hi"], worktree: gitFix.linked, readonlyEnv: "0", sessionId: "001-0-reflect-20270101-101010-abcd1234" }), true, "reflect session must stay RO");
    assert.equal(s.resolveReadOnly({ argv: ["-p", "hi"], worktree: gitFix.linked, readonlyEnv: "0", sessionId: "a".repeat(38) + "-0-execute-20270101-101010-abcd1234" }), true, "truncated sessionId must fail closed RO");
    assert.equal(s.resolveReadOnly({ argv: ["-p", "hi"], worktree: gitFix.linked, readonlyEnv: "0", sessionId: "" }), true, "missing sessionId and role must stay RO");
    assert.equal(s.resolveReadOnly({ argv: ["-p", "hi"], worktree: gitFix.linked, sessionId: "001-fix-auth-0-execute-20270101-101010-abcd1234" }), false, "hyphenated execute session on linked worktree must be writable");

    // Worktree validation + secrets masking
    assert.throws(() => s.validateWorktreePath(gitFix.primary, { factoryDir: gitFix.primary, secretsDir: path.join(gitFix.primary, "secrets"), readOnly: false }), /writable mount of factory root/);
    assert.equal(s.validateWorktreePath(gitFix.primary, { factoryDir: gitFix.primary, secretsDir: path.join(gitFix.primary, "secrets"), readOnly: true }), fs.realpathSync(gitFix.primary));
    assert.throws(() => s.validateWorktreePath(path.join(gitFix.primary, "secrets"), { factoryDir: gitFix.primary, secretsDir: path.join(gitFix.primary, "secrets"), readOnly: true }), /secrets/);
    assert.throws(() => s.validateWorktreePath("/tmp/a:b", { factoryDir: gitFix.primary, secretsDir: path.join(gitFix.primary, "secrets"), readOnly: true }), /forbidden characters/);

    // Verify end-to-end mask mounts in wrapper when mounting factoryDir RO
    const captured = [];
    const ledger = path.join(mkDir("led-mask"), "ledger.jsonl");
    const authBase = mkDir("auth-mask");
    fs.chmodSync(authBase, 0o700);
    const out = makeCaptureStream();
    const err = makeCaptureStream();
    const code = await w.runAgentWrapper("claude", ["-p", "hi"], {
      factoryDir: REPO,
      secretsDir: mkDir("sec-other"),
      authBase,
      env: { ...process.env, SF_LEDGER: ledger, NOODLE_WORKTREE: gitFix.primary, NOODLE_SESSION_ID: "schedule-20270101-101010-abcd1234" },
      stdout: out,
      stderr: err,
      stdinIsTTY: true,
      heartbeatMs: 0,
      skipSignalHandlers: true,
      spawnPodman: fakePodmanFactory({ stdoutLines: ['{"type":"result","total_cost_usd":0.01}'], capture: captured }),
    });
    assert.equal(code, 0, "RO primary run should exit 0: " + err.text());
    assert.equal(captured.length, 1);
    const argsStr = captured[0].join(" ");
    assert.ok(argsStr.includes(":/work:ro,Z"), "primary checkout must mount ro,Z");
    assert.ok(argsStr.includes(":/work/secrets:ro,Z"), "secrets/ inside primary checkout must be masked ro,Z");
  },

  async claudeAndCodexArgRewrite({ s }) {
    const rw = s.rewriteProviderArgs({
      provider: "claude",
      argv: ["--max-budget-usd", "999", "--max-budget-usd=500", "--dangerously-skip-permissions", "--permission-mode", "bypassPermissions", "-p", "hi"],
      readOnly: true,
      capUsd: 0.5,
      isMeta: false,
    });
    assert.equal(rw.filter((x) => x.startsWith("--max-budget-usd")).length, 1, "must have exactly one --max-budget-usd");
    assert.equal(rw[rw.indexOf("--max-budget-usd") + 1], "0.50", "must enforce clamped cap");
    assert.equal(rw.includes("--dangerously-skip-permissions"), false, "RO must strip --dangerously-skip-permissions");
    assert.equal(rw.includes("bypassPermissions"), false, "RO must strip caller --permission-mode");
    assert.equal(rw[rw.indexOf("--permission-mode") + 1], "plan", "RO must inject --permission-mode plan");

    const cw = s.rewriteProviderArgs({
      provider: "codex",
      argv: ["exec", "--json", "hi"],
      readOnly: false,
      capUsd: 0.5,
      isMeta: false,
      modelEnv: "",
    });
    assert.deepEqual(cw.slice(0, 3), ["exec", "-m", "gpt-6.2-sol"], "codex default model must be injected after exec");
  },

  async i2EnvAndBudgetCaps({ s, w }) {
    const childEnv = w.buildLedgerChildEnv({ SF_BUDGET_USD: "1000", SF_RESERVATION_TTL_MS: "1", SF_MAX_RUNS: "0", PATH: "/usr/bin" });
    assert.equal("SF_BUDGET_USD" in childEnv, false, "SF_BUDGET_USD must be stripped from ledger child env");
    assert.equal("SF_RESERVATION_TTL_MS" in childEnv, false, "SF_RESERVATION_TTL_MS must be stripped from ledger child env");
    assert.equal(childEnv.SF_MAX_RUNS, "0", "SF_MAX_RUNS must be preserved for operator lower cap / kill switch");

    assert.equal(w.resolveRunBudgetUsd({ SF_BUDGET_USD: "1000" }), 100, "run budget must clamp to $100");
    assert.equal(w.resolveRunBudgetUsd({ SF_BUDGET_USD: "0" }), 0, "SF_BUDGET_USD=0 must stay 0");
    assert.equal(w.resolveRunBudgetUsd({ SF_BUDGET_USD: "   " }), 0, "whitespace SF_BUDGET_USD must fail closed to 0");

    assert.throws(() => s.validateSandboxConfig({ env: { SF_AGENT_NETWORK: "host" }, factoryDir: REPO }), /SF_AGENT_NETWORK/);
    assert.throws(() => s.validateSandboxConfig({ env: { SF_AGENT_IMAGE: "evil/img:latest" }, factoryDir: REPO }), /SF_AGENT_IMAGE/);
    assert.throws(() => s.validateSandboxConfig({ env: { SF_SECRETS_DIR: "/etc" }, factoryDir: REPO }), /SF_SECRETS_DIR/);

    // SF_MAX_RUNS=0 blocks run before podman spawns
    const captured = [];
    const ledger = path.join(mkDir("led-kill"), "ledger.jsonl");
    const authBase = mkDir("auth-kill");
    fs.chmodSync(authBase, 0o700);
    const code = await w.runAgentWrapper("claude", ["--version"], {
      factoryDir: REPO,
      secretsDir: mkDir("sec-kill"),
      authBase,
      env: { ...process.env, SF_LEDGER: ledger, SF_MAX_RUNS: "0" },
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
      stdinIsTTY: true,
      heartbeatMs: 0,
      skipSignalHandlers: true,
      spawnPodman: fakePodmanFactory({ capture: captured }),
    });
    assert.equal(code, 2, "SF_MAX_RUNS=0 must refuse with exit 2");
    assert.equal(captured.length, 0, "podman must not spawn when ledger refuses");

    // B2: SF_TICKET_BUDGET_USD=0, bogus, and --max-budget-usd 0 must exit 2 before reserving/spawning
    for (const [label, extraEnv, argv] of [
      ["SF_TICKET_BUDGET_USD=0", { SF_TICKET_BUDGET_USD: "0" }, ["-p", "hi"]],
      ["SF_TICKET_BUDGET_USD=bogus", { SF_TICKET_BUDGET_USD: "bogus" }, ["-p", "hi"]],
      ["--max-budget-usd 0", {}, ["--max-budget-usd", "0", "-p", "hi"]],
    ]) {
      const capLog = [];
      const ledZero = path.join(mkDir("led-zero"), "ledger.jsonl");
      const codeZ = await w.runAgentWrapper("claude", argv, {
        factoryDir: REPO,
        secretsDir: mkDir("sec-zero"),
        authBase,
        env: { ...process.env, SF_LEDGER: ledZero, NOODLE_WORKTREE: gitFix.linked, NOODLE_SESSION_ID: "001-0-review-20270101-101010-abcd1234", ...extraEnv },
        stdout: makeCaptureStream(),
        stderr: makeCaptureStream(),
        stdinIsTTY: true,
        heartbeatMs: 0,
        skipSignalHandlers: true,
        spawnPodman: fakePodmanFactory({ capture: capLog }),
      });
      assert.equal(codeZ, 2, label + " must exit 2 before reserving");
      assert.equal(capLog.length, 0, label + " must not spawn podman");
      assert.equal(fs.existsSync(ledZero), false, label + " must not write ledger");
    }
  },

  async authStagingAndErrors({ s, w }) {
    const badPerm = mkDir("auth-755");
    fs.chmodSync(badPerm, 0o755);
    assert.throws(() => s.ensureAuthBase(badPerm), /0700/);

    const target = mkDir("auth-sym-target");
    fs.chmodSync(target, 0o700);
    const sym = path.join(mkDir("auth-sym-parent"), "link");
    fs.symlinkSync(target, sym);
    assert.throws(() => s.ensureAuthBase(sym), /symlink/);

    // Missing codex auth on non-meta -> exit 1, ErrProviderAuthMissing, $0 record
    const ledger = path.join(mkDir("led-auth"), "ledger.jsonl");
    const authBase = mkDir("auth-ok");
    fs.chmodSync(authBase, 0o700);
    const err = makeCaptureStream();
    const code = await w.runAgentWrapper("codex", ["exec", "--json", "hi"], {
      factoryDir: REPO,
      secretsDir: mkDir("sec-empty"),
      authBase,
      env: { ...process.env, SF_LEDGER: ledger, NOODLE_WORKTREE: gitFix.linked, NOODLE_SESSION_ID: "001-0-execute-20270101-101010-abcd1234" },
      stdout: makeCaptureStream(),
      stderr: err,
      stdinIsTTY: true,
      heartbeatMs: 0,
      skipSignalHandlers: true,
      spawnPodman: fakePodmanFactory({}),
    });
    assert.equal(code, 1, "missing codex auth must exit 1");
    assert.ok(err.text().includes("provider auth missing"), "must report provider auth missing");
    const rows = fs.readFileSync(ledger, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(rows.length, 1, "must settle reservation on auth failure");
    assert.equal(rows[0].estUsd, 0, "auth failure must charge $0");
  },

  async n2RawLogRedaction({ s, w }) {
    const fakeAnt = "sk-ant-" + "api03-FAKEFAKEFAKEFAKE1234567890abcdef";
    const fakeOai = "sk-" + "FAKEOPENAI1234567890abcdefghij";
    const fakeGh = "ghp_" + "FAKEGITHUB1234567890abcdefghij";
    const fakeTg = "123456789:" + "AAFakeTelegramBotToken1234567890abcd";
    const fakeJwt = "eyJhbGciOiJIUzI1NiJ9." + "eyJzdWIiOiJmYWtlMTIzNDU2In0." + "FakeSignature1234567890";
    const jsonLine = JSON.stringify({
      type: "assistant",
      text: "line1\n" + fakeAnt + "\n" + fakeOai + " " + fakeGh + " " + fakeTg + "\nAuthorization: Bearer FakeBearerToken999\n" + fakeJwt,
      access_token: "super-secret-oauth-value",
    });

    const ledger = path.join(mkDir("led-raw"), "ledger.jsonl");
    const authBase = mkDir("auth-raw");
    fs.chmodSync(authBase, 0o700);
    const rawLog = path.join(mkDir("rawlog"), "raw.ndjson");
    const out = makeCaptureStream();
    const oversizeLine = '{"type":"blob","data":"' + "A".repeat(4 * 1024 * 1024 + 64) + fakeAnt + '"}';
    const code = await w.runAgentWrapper("claude", ["-p", "hi"], {
      factoryDir: REPO,
      secretsDir: mkDir("sec-raw"),
      authBase,
      env: { ...process.env, SF_LEDGER: ledger, SF_AGENT_RAW_LOG: rawLog, NOODLE_WORKTREE: gitFix.linked, NOODLE_SESSION_ID: "001-0-review-20270101-101010-abcd1234" },
      stdout: out,
      stderr: makeCaptureStream(),
      stdinIsTTY: true,
      heartbeatMs: 0,
      skipSignalHandlers: true,
      spawnPodman: fakePodmanFactory({ stdoutLines: [jsonLine, oversizeLine, '{"type":"result","total_cost_usd":0.02}'] }),
    });
    assert.equal(code, 0);
    assert.equal(fs.statSync(rawLog).mode & 0o777, 0o600, "raw log must be mode 0600");
    const logged = fs.readFileSync(rawLog, "utf8");
    for (const secret of [fakeAnt, fakeOai, fakeGh, fakeTg, "FakeBearerToken999", fakeJwt, "super-secret-oauth-value"]) {
      assert.equal(logged.includes(secret), false, "secret not redacted in SF_AGENT_RAW_LOG: " + secret.slice(0, 12));
    }
    assert.ok(logged.includes("[REDACTED: line exceeded 4 MiB limit]"), "oversize line must be dropped/redacted");
    assert.ok(out.text().includes(fakeAnt), "forwarded stdout must remain unchanged");
  },

  async costAndHeartbeat({ s, w }) {
    // B3: Claude exit 0 without any cost field must charge capUsd (estimated: true)
    const claudeNoCost = s.createCostAccumulator("claude");
    claudeNoCost.pushLine("hello plain text without json cost");
    const ncRes = claudeNoCost.finalize({ capUsd: 0.5, exitCode: 0, isMeta: false, spawnError: false });
    assert.equal(ncRes.usd, 0.5, "Claude exit 0 without cost field must charge capUsd");
    assert.equal(ncRes.estimated, true, "Claude missing cost must be marked estimated");

    // Codex cached pricing
    const acc = s.createCostAccumulator("codex");
    acc.pushLine(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 2000 } }));
    const res = acc.finalize({ capUsd: 5, exitCode: 0, isMeta: false, spawnError: false });
    // uncached = 4000 * 0.015/1000 = 0.06; cached = 8000 * 0.0015/1000 = 0.012 => 0.072
    assert.ok(Math.abs(res.usd - 0.072) < 1e-6, "codex cached pricing expected 0.072, got " + res.usd);
    assert.equal(res.tokens, 12000);
    assert.equal(res.estimated, true);

    // Heartbeat calls --refresh
    const refreshCalls = [];
    const ledger = path.join(mkDir("led-hb"), "ledger.jsonl");
    const authBase = mkDir("auth-hb");
    fs.chmodSync(authBase, 0o700);
    const code = await w.runAgentWrapper("claude", ["--version"], {
      factoryDir: REPO,
      secretsDir: mkDir("sec-hb"),
      authBase,
      env: { ...process.env, SF_LEDGER: ledger },
      stdout: makeCaptureStream(),
      stderr: makeCaptureStream(),
      stdinIsTTY: true,
      heartbeatMs: 40,
      skipSignalHandlers: true,
      spawnLedgerAsync: async (_f, args) => { refreshCalls.push(args); return { status: 0, stdout: '{"ok":true}', stderr: "" }; },
      spawnPodman: fakePodmanFactory({ stdoutLines: ["1.0.0"], delayMs: 140 }),
    });
    assert.equal(code, 0);
    assert.ok(refreshCalls.length >= 1, "heartbeat must call ledger --refresh while running");
    assert.ok(refreshCalls[0].includes("--refresh"), "heartbeat args must include --refresh");
  },

  async i3NoodleConfigGuard({ s }) {
    const binDir = path.join(REPO, "bin/sf-agent-bin");
    const d = mkDir("noodle-cfg");
    const writeCfg = (name, body) => { const p = path.join(d, name); fs.writeFileSync(p, body); return p; };

    const rPod = s.assertEffectiveNoodleConfig(writeCfg("pod.toml", '[runtime]\ndefault = "podman"\n'), binDir);
    assert.equal(rPod.ok, true);
    assert.equal(rPod.active, false);

    const rProc = s.assertEffectiveNoodleConfig(writeCfg("proc.toml", '[runtime]\ndefault = "process"\n[agents.claude]\npath = "' + binDir + '"\n[agents.codex]\npath = "' + binDir + '"\n'), binDir);
    assert.equal(rProc.ok, true);
    assert.equal(rProc.active, true);

    const fakeHostBin = mkDir("fake-host-bin");
    fs.writeFileSync(path.join(fakeHostBin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.chmodSync(path.join(fakeHostBin, "claude"), 0o755);
    assert.throws(() => s.assertEffectiveNoodleConfig(writeCfg("host.toml", '[runtime]\ndefault = "process"\n[agents.claude]\npath = "' + fakeHostBin + '"\n[agents.codex]\npath = "' + binDir + '"\n'), binDir), /resolves to/);
    assert.throws(() => s.assertEffectiveNoodleConfig(writeCfg("rel.toml", '[runtime]\ndefault = "process"\n[agents.claude]\npath = "bin/sf-agent-bin"\n[agents.codex]\npath = "' + binDir + '"\n'), binDir), /must be absolute/);
    assert.throws(() => s.assertEffectiveNoodleConfig(writeCfg("miss.toml", '[runtime]\ndefault = "process"\n[agents.claude]\npath = "' + binDir + '"\n'), binDir), /missing \[agents\.codex\]/);
    assert.throws(() => s.assertEffectiveNoodleConfig(writeCfg("unk.toml", '[runtime]\ndefault = "docker"\n'), binDir), /unknown runtime.default/);
  },

  async multiProcessClaimAndStaleLock({ ledgerPathOverride = LEDGER_SRC_PATH } = {}) {
    // 1) 8 concurrent processes racing --claim on the same fork reservation
    const led = path.join(mkDir("mp-claim"), "ledger.jsonl");
    const L = await import(pathToFileURL(ledgerPathOverride).href + "?mp=" + (++seq));
    const rf = L.reserveForks(led, { count: 1, estUsd: 1, budgetUsd: 10, ticket: "t-mp", cli: "claude", model: "default" });
    assert.equal(rf.ok, true, "reserveForks failed");
    const id = rf.forks[0].reservationId;
    const results = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
      const c = spawn(process.execPath, [ledgerPathOverride, "--ledger", led, "--budget-usd", "10", "--claim", id], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      c.stdout.on("data", (d) => { out += d.toString("utf8"); });
      c.on("close", (code) => resolve({ code, out }));
    })));
    const winners = results.filter((x) => x.code === 0);
    const losers = results.filter((x) => x.code === 2);
    assert.equal(winners.length, 1, "exactly 1 concurrent --claim must succeed, got " + winners.length);
    assert.equal(losers.length, 7, "7 concurrent --claim must be refused, got " + losers.length);

    // 2) Stale lock with DEAD pid -> cleanly taken over
    const ledDead = path.join(mkDir("stale-dead"), "ledger.jsonl");
    const deadLock = ledDead + ".lock";
    fs.writeFileSync(deadLock, JSON.stringify({ pid: 999999, token: "deadtok", ts: Date.now() - 60000 }) + "\n");
    const oldTime = new Date(Date.now() - 60000);
    fs.utimesSync(deadLock, oldTime, oldTime);
    const rDead = spawnSync(process.execPath, [ledgerPathOverride, "--ledger", ledDead, "--budget-usd", "10", "--est-usd", "0.1", "--reserve"], { encoding: "utf8" });
    assert.equal(rDead.status, 0, "dead stale lock must be taken over: " + rDead.stderr);
    assert.equal(fs.existsSync(deadLock + ".takeover"), false, ".takeover must be cleaned up");

    // 3) Stale lock with LIVE pid -> must NOT be evicted
    const ledLive = path.join(mkDir("stale-live"), "ledger.jsonl");
    const liveLock = ledLive + ".lock";
    fs.writeFileSync(liveLock, JSON.stringify({ pid: process.pid, token: "livetok", ts: Date.now() - 60000 }) + "\n");
    fs.utimesSync(liveLock, oldTime, oldTime);
    // Use short LOCK_TIMEOUT_MS copy so test runs in ~200ms
    const shortLedger = path.join(mkDir("short-led"), "ledger.mjs");
    fs.writeFileSync(shortLedger, fs.readFileSync(ledgerPathOverride, "utf8").replace("LOCK_TIMEOUT_MS = 10_000", "LOCK_TIMEOUT_MS = 150"));
    const rLive = spawnSync(process.execPath, [shortLedger, "--ledger", ledLive, "--budget-usd", "10", "--est-usd", "0.1", "--reserve"], { encoding: "utf8" });
    assert.notEqual(rLive.status, 0, "live PID lock must NOT be evicted even when mtime > LOCK_STALE_MS");
    const afterMeta = JSON.parse(fs.readFileSync(liveLock, "utf8"));
    assert.equal(afterMeta.token, "livetok", "live lock token must remain intact");
  },

  async signalAndWatchdogWiring({ wp }) {
    const stubDir = mkDir("stub-podman");
    const logFile = path.join(stubDir, "podman.log");
    const readyFile = path.join(stubDir, "ready");
    const stubPath = path.join(stubDir, "podman");
    fs.writeFileSync(stubPath, [
      "#!/bin/sh",
      'echo "$@" >> ' + JSON.stringify(logFile),
      'if [ "$1" = "run" ]; then',
      '  touch ' + JSON.stringify(readyFile),
      '  sleep 30',
      '  exit 0',
      'fi',
      'exit 0',
    ].join("\n") + "\n", { mode: 0o755 });

    const waitForFile = async (fp, ms = 4000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fs.existsSync(fp)) return true;
        await new Promise((r) => setTimeout(r, 40));
      }
      return false;
    };
    const waitForLog = async (substr, ms = 5000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fs.existsSync(logFile) && fs.readFileSync(logFile, "utf8").includes(substr)) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return false;
    };

    const runEnv = { ...process.env, PATH: stubDir + ":" + (process.env.PATH || "") };

    // Case A: SIGTERM mid-run -> wrapper kills child, runs podman rm -f -t 0, records ledger, exits 143
    const ledTerm = path.join(mkDir("led-term"), "ledger.jsonl");
    const cTerm = spawn(process.execPath, [wp, "claude", "--version"], {
      cwd: REPO,
      env: { ...runEnv, SF_LEDGER: ledTerm },
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.equal(await waitForFile(readyFile), true, "stub podman run did not start for SIGTERM test");
    const termExit = new Promise((r) => cTerm.once("close", (code, sig) => r({ code, sig })));
    cTerm.kill("SIGTERM");
    const termRes = await termExit;
    assert.equal(termRes.code, 143, "SIGTERM must exit 143 via wrapper signal handler, got " + JSON.stringify(termRes));
    assert.equal(await waitForLog("rm -f -t 0 sf-noodle-"), true, "SIGTERM handler must invoke podman rm -f -t 0");
    const termRows = fs.readFileSync(ledTerm, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(termRows.length, 1, "SIGTERM must settle ledger row");
    assert.equal(termRows[0].exitCode, 143, "SIGTERM ledger row must record exitCode 143");

    // Case B: SIGKILL mid-run -> wrapper's own detached watchdog invokes podman rm -f -t 0
    fs.rmSync(logFile, { force: true });
    fs.rmSync(readyFile, { force: true });
    const ledKill = path.join(mkDir("led-sigkill"), "ledger.jsonl");
    const cKill = spawn(process.execPath, [wp, "claude", "--version"], {
      cwd: REPO,
      env: { ...runEnv, SF_LEDGER: ledKill },
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.equal(await waitForFile(readyFile), true, "stub podman run did not start for SIGKILL test");
    cKill.kill("SIGKILL");
    assert.equal(await waitForLog("rm -f -t 0 sf-noodle-"), true, "wrapper detached watchdog must invoke podman rm -f -t 0 after SIGKILL");
  },

  async orphanSweep({ s }) {
    if (FAST) return;
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    const suffix = process.pid + "-" + (++seq);
    const legacy = "sf-sweep-legacy-" + suffix;
    const orphan = "sf-sweep-orphan-" + suffix;
    const live = "sf-sweep-live-" + suffix;
    const specs = [
      [legacy, []],
      [orphan, ["--label", "sf.wrapper=1", "--label", "sf.wrapper.pid=" + dead]],
      [live, ["--label", "sf.wrapper=1", "--label", "sf.wrapper.pid=" + process.pid]],
    ];
    try {
      for (const [name, labels] of specs) {
        const c = spawnSync("podman", ["create", "--name", name, ...labels, "--network", "sf", "localhost/sf-agent:local", "true"], { encoding: "utf8" });
        assert.equal(c.status, 0, "could not create sweep test container: " + c.stderr);
      }
      s.sweepOrphanContainers();
      const exists = (name) => spawnSync("podman", ["container", "exists", name]).status === 0;
      assert.equal(exists(orphan), false, "orphan sweep must remove container of dead wrapper");
      assert.equal(exists(legacy), true, "orphan sweep must keep unlabeled legacy container");
      assert.equal(exists(live), true, "orphan sweep must keep container of live wrapper");
    } finally {
      spawnSync("podman", ["rm", "-f", "-t", "0", "--ignore", legacy, orphan, live], { stdio: "ignore" });
    }
  },

  async liveContainerAndWatchdog() {
    if (FAST) return;
    // Live claude --version inside Podman container
    const led = path.join(mkDir("live-led"), "ledger.jsonl");
    const r1 = spawnSync(path.join(REPO, "bin/sf-agent-bin/claude"), ["--version"], {
      env: { ...process.env, SF_LEDGER: led },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(r1.status, 0, "live claude --version failed: " + r1.stderr);
    assert.ok(r1.stdout.trim().length > 0, "live claude --version must print output");
    const rows1 = fs.readFileSync(led, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(rows1.length, 1, "live claude --version must write 1 ledger row");
    assert.ok(rows1[0].reservationId, "ledger row must include reservationId");

    // Live codex --version inside Podman container
    const r2 = spawnSync(path.join(REPO, "bin/sf-agent-bin/codex"), ["--version"], {
      env: { ...process.env, SF_LEDGER: led },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(r2.status, 0, "live codex --version failed: " + r2.stderr);
    const rows2 = fs.readFileSync(led, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(rows2.length, 2, "live codex --version must write 2nd ledger row");

    // Live SIGKILL watchdog test: start a real container via sf-sandbox watchdog + kill wrapper with SIGKILL
    const cname = "sf-noodle-wdtest-" + process.pid + "-" + Date.now();
    const sleeper = spawn("sleep", ["30"]);
    const fakeAuth = mkDir("wd-auth");
    const runC = spawnSync("podman", ["run", "-d", "--rm", "--name", cname, "--label", "sf.wrapper=1", "--label", "sf.wrapper.pid=" + sleeper.pid, "--network", "sf", "localhost/sf-agent:local", "sleep", "60"], { encoding: "utf8" });
    assert.equal(runC.status, 0, "failed to start test container: " + runC.stderr);
    const wd = spawn(process.execPath, [SANDBOX_SRC_PATH, "--watchdog", String(sleeper.pid), cname, fakeAuth, "podman"], { detached: true, stdio: "ignore" });
    wd.unref();
    process.kill(sleeper.pid, "SIGKILL");
    let gone = false;
    for (let i = 0; i < 30; i++) {
      await new Promise((res) => setTimeout(res, 250));
      const ps = spawnSync("podman", ["ps", "-a", "--filter", "name=^" + cname + "$", "--format", "{{.Names}}"], { encoding: "utf8" });
      if (!ps.stdout.trim() && !fs.existsSync(fakeAuth)) { gone = true; break; }
    }
    if (!gone) spawnSync("podman", ["rm", "-f", "-t", "0", cname], { stdio: "ignore" });
    assert.equal(gone, true, "watchdog must remove container and authDir after wrapper SIGKILL");
  },
};

const mutants = [
  { name: "i5-primary-writable", file: "sandbox", from: "if (!worktree || !isLinkedGitWorktree(worktree)) return true;", to: "if (!worktree) return true;", check: "i5ReadOnlyMatrix" },
  { name: "i5-readonly-env-ignored", file: "sandbox", from: 'if (String(readonlyEnv || "").trim() === "1") return true;', to: "if (false) return true;", check: "i5ReadOnlyMatrix" },
  { name: "i5-non-execute-writable", file: "sandbox", from: 'const WRITABLE_TASKS = new Set(["execute"]);', to: 'const WRITABLE_TASKS = new Set(["execute", "review"]);', check: "i5ReadOnlyMatrix" },
  { name: "i5-truncated-session-writable", file: "sandbox", from: "if (!base || base.length >= 47) return null;", to: "if (!base) return null;", check: "i5ReadOnlyMatrix" },
  { name: "i5-secrets-unmasked", file: "wrapper", from: "maskMounts = collectSecretMaskMounts(worktree, { secretsDir: sandbox.secretsDir, emptyDir });", to: "maskMounts = [];", check: "i5ReadOnlyMatrix" },
  { name: "i5-claude-budget-not-stripped", file: "sandbox", from: 'if (a === "--max-budget-usd") { i++; continue; }', to: "if (false) { i++; continue; }", check: "claudeAndCodexArgRewrite" },
  { name: "i5-claude-dangerously-kept-ro", file: "sandbox", from: 'if (a === "--dangerously-skip-permissions" || a === "--allow-dangerously-skip-permissions") continue;', to: "if (false) continue;", check: "claudeAndCodexArgRewrite" },
  { name: "i2-env-cap-leaks", file: "wrapper", from: "delete childEnv.SF_BUDGET_USD;", to: "// keep SF_BUDGET_USD", check: "i2EnvAndBudgetCaps" },
  { name: "i2-max-runs-stripped", file: "wrapper", from: "delete childEnv.SF_RESERVATION_TTL_MS;", to: "delete childEnv.SF_RESERVATION_TTL_MS; delete childEnv.SF_MAX_RUNS;", check: "i2EnvAndBudgetCaps" },
  { name: "i2-budget-unclamped", file: "wrapper", from: "const HARD_MAX_BUDGET_USD = 100;", to: "const HARD_MAX_BUDGET_USD = 1000;", check: "i2EnvAndBudgetCaps" },
  { name: "i2-network-host-allowed", file: "sandbox", from: "if (netEnv && netEnv !== DEFAULT_NETWORK) {", to: "if (false) {", check: "i2EnvAndBudgetCaps" },
  { name: "i3-config-allows-host-bin", file: "sandbox", from: "if (fs.realpathSync(candidate) !== expected) {", to: "if (false) {", check: "i3NoodleConfigGuard" },
  { name: "i3-config-allows-relative-path", file: "sandbox", from: "if (!path.isAbsolute(expanded)) {", to: "if (false) {", check: "i3NoodleConfigGuard" },
  { name: "i1-no-heartbeat", file: "wrapper", from: "if (heartbeatMs > 0) {", to: "if (false) {", check: "costAndHeartbeat" },
  { name: "i1-codex-cached-pricing-dropped", file: "sandbox", from: "const CODEX_CACHED_USD_PER_1K = 0.0015;", to: "const CODEX_CACHED_USD_PER_1K = 0.015;", check: "costAndHeartbeat" },
  { name: "auth-dir-mode-not-checked", file: "sandbox", from: "if ((st.mode & 0o777) !== 0o700) {", to: "if (false) {", check: "authStagingAndErrors" },
  { name: "raw-log-unredacted", file: "wrapper", from: "redactRawLine(line)", to: "line", check: "n2RawLogRedaction" },
  { name: "raw-log-plain-text-only", file: "sandbox", from: 'if (t.startsWith("{") || t.startsWith("[")) {', to: "if (false) {", check: "n2RawLogRedaction" },
  { name: "i2-zero-ticket-cap-runs", file: "wrapper", from: "if (!isMeta && !forkClaim && !(capUsd >= 0.01)) {", to: "if (false) {", check: "i2EnvAndBudgetCaps" },
  { name: "i1-claude-missing-cost-free", file: "sandbox", from: "if ((!claudeSawCost || ((exitCode !== 0 || lineTruncated) && claudeUsd === 0)) && !isMeta) {", to: "if ((exitCode !== 0 || lineTruncated) && claudeUsd === 0 && !isMeta) {", check: "costAndHeartbeat" },
  { name: "signal-handler-missing", file: "wrapper", from: "installSignals();", to: "// skip installSignals();", check: "signalAndWatchdogWiring" },
  { name: "watchdog-not-spawned", file: "wrapper", from: "if (enableWatchdog) {", to: "if (false) {", check: "signalAndWatchdogWiring" },
  { name: "orphan-sweep-unsupported-format", file: "sandbox", from: "\"{{.Names}} {{index .Labels \\\"sf.wrapper.pid\\\"}}\"", to: "\"{{.Names}} {{.Label \\\"sf.wrapper.pid\\\"}}\"", check: "orphanSweep", liveOnly: true },
  { name: "stale-lock-evicts-live-pid", file: "ledger", from: "function isPidAlive(pid) {", to: "function isPidAlive(pid) { return false;", check: "multiProcessClaimAndStaleLock" },
];

let failures = 0;
try {
const headMods = await loadModules();

for (const [name, fn] of Object.entries(checks)) {
  try {
    await fn(headMods);
    console.log("  PASS " + name);
  } catch (err) {
    failures++;
    console.log("  FAIL " + name + ": " + (err && err.message ? err.message.split("\n")[0] : err));
  }
}

for (const m of mutants) {
  if (FAST && m.liveOnly) continue;
  let sSrc = sandboxSrc;
  let wSrc = wrapperSrc;
  let ledgerPathOverride = LEDGER_SRC_PATH;
  if (m.file === "sandbox") {
    sSrc = sandboxSrc.replace(m.from, m.to);
    if (sSrc === sandboxSrc) { failures++; console.log("  SURVIVED mutant " + m.name + ": replacement did not apply"); continue; }
  } else if (m.file === "wrapper") {
    wSrc = wrapperSrc.replace(m.from, m.to);
    if (wSrc === wrapperSrc) { failures++; console.log("  SURVIVED mutant " + m.name + ": replacement did not apply"); continue; }
  } else if (m.file === "ledger") {
    const mutated = ledgerSrc.replace(m.from, m.to);
    if (mutated === ledgerSrc) { failures++; console.log("  SURVIVED mutant " + m.name + ": replacement did not apply"); continue; }
    ledgerPathOverride = path.join(mkDir("mut-led"), "ledger.mjs");
    fs.writeFileSync(ledgerPathOverride, mutated);
  }
  const mods = m.file === "ledger" ? { ledgerPathOverride } : await loadModules({ sSrc, wSrc });
  try {
    await checks[m.check](mods);
    failures++;
    console.log("  SURVIVED mutant " + m.name + ": check " + m.check + " passed");
  } catch (err) {
    console.log("  CAUGHT mutant " + m.name + ": " + String(err && err.message ? err.message : err).split("\n")[0]);
  }
}

} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
if (failures === 0) {
  console.log("prove-agent-wrappers: ALL PASS");
  process.exit(0);
}
console.log("prove-agent-wrappers: FAIL (" + failures + ")");
process.exit(1);
