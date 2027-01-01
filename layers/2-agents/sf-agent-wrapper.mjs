#!/usr/bin/env node
// Thin agent wrapper orchestrator: coordinates ledger.mjs (I1, I2, I4) and sf-sandbox.mjs (I5, N2).
// Invoked by bin/sf-agent-bin/{claude,codex}.
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import {
  MAX_RAW_LINE_BYTES,
  ProviderAuthMissingError,
  buildPodmanArgs,
  collectSecretMaskMounts,
  createCostAccumulator,
  isMetaCommand,
  parseCliFlags,
  redactRawLine,
  resolveReadOnly,
  rewriteProviderArgs,
  sanitizePodmanName,
  stageAuth,
  sweepOrphanContainers,
  validateSandboxConfig,
  validateWorktreePath,
} from "./sf-sandbox.mjs";

const HARD_MAX_BUDGET_USD = 100;
const DEFAULT_TICKET_BUDGET_USD = 0.50;
const DEFAULT_HEARTBEAT_MS = 60_000;
const SELF_DIR = path.dirname(fileURLToPath(import.meta.url));
const SANDBOX_PATH = path.join(SELF_DIR, "sf-sandbox.mjs");

export function resolveRunBudgetUsd(env = process.env) {
  const raw = env.SF_BUDGET_USD;
  if (raw == null || String(raw) === "") return HARD_MAX_BUDGET_USD;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(HARD_MAX_BUDGET_USD, Math.max(0, n)) : 0;
}

export function resolveSessionCapUsd({ cliCap, envCap, runBudgetUsd }) {
  let req = DEFAULT_TICKET_BUDGET_USD;
  if (cliCap != null) {
    if (!Number.isFinite(cliCap) || cliCap <= 0) return 0;
    req = cliCap;
  } else if (envCap != null && String(envCap) !== "") {
    const n = Number(envCap);
    if (!Number.isFinite(n) || n <= 0) return 0;
    req = n;
  }
  return Math.min(req, runBudgetUsd);
}

// I2 (with explicit deviation): strip SF_BUDGET_USD and SF_RESERVATION_TTL_MS,
// keep SF_MAX_RUNS so operator lower caps / SF_MAX_RUNS=0 kill switch still apply (ledger clamps <= 200).
export function buildLedgerChildEnv(env = process.env) {
  const childEnv = { ...env };
  delete childEnv.SF_BUDGET_USD;
  delete childEnv.SF_RESERVATION_TTL_MS;
  return childEnv;
}

function defaultSpawnLedgerSync(factoryDir, args, env) {
  const ledgerScript = path.join(factoryDir, "layers", "2-agents", "ledger.mjs");
  const r = spawnSync(process.execPath, [ledgerScript, ...args], {
    encoding: "utf8",
    env: buildLedgerChildEnv(env),
    timeout: 15_000,
  });
  return { status: r.status ?? 1, stdout: r.stdout || "", stderr: r.stderr || "" };
}

function defaultSpawnLedgerAsync(factoryDir, args, env) {
  const ledgerScript = path.join(factoryDir, "layers", "2-agents", "ledger.mjs");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ledgerScript, ...args], {
      env: buildLedgerChildEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => resolve({ status: 1, stdout, stderr: err.message }));
    child.on("close", (code) => resolve({ status: code ?? 1, stdout, stderr }));
  });
}

function parseJsonTail(text) {
  const lines = String(text || "").trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]); } catch {}
  }
  return null;
}

export async function runAgentWrapper(provider, argv, deps = {}) {
  const normProvider = String(provider || "").trim().toLowerCase();
  if (normProvider !== "claude" && normProvider !== "codex") {
    throw new Error("unsupported provider: " + provider);
  }
  const env = deps.env || process.env;
  const cwd = deps.cwd || process.cwd();
  const factoryDir = deps.factoryDir || path.resolve(SELF_DIR, "../..");
  const podmanBin = deps.podmanBin || "podman";
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const stdinIsTTY = deps.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  const heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const spawnLedgerSync = deps.spawnLedgerSync || defaultSpawnLedgerSync;
  const spawnLedgerAsync = deps.spawnLedgerAsync || defaultSpawnLedgerAsync;
  const spawnPodman = deps.spawnPodman || ((args, opts) => spawn(podmanBin, args, opts));
  const killContainer = deps.killContainer || ((name) => {
    spawnSync(podmanBin, ["rm", "-f", "-t", "0", name], { stdio: "ignore", timeout: 5000 });
  });
  const enableWatchdog = deps.enableWatchdog ?? !deps.spawnPodman;
  const enableOrphanSweep = deps.enableOrphanSweep ?? !deps.spawnPodman;

  const ignoreEpipe = (err) => { if (err && err.code !== "EPIPE") throw err; };
  stdout.on?.("error", ignoreEpipe);
  stderr.on?.("error", ignoreEpipe);

  const isMeta = isMetaCommand(argv);
  const sandbox = validateSandboxConfig({
    env,
    factoryDir,
    secretsDirOverride: deps.secretsDir ?? null,
  });

  const rawLedger = String(env.SF_LEDGER ?? "").trim();
  if (rawLedger.includes("\0")) throw new Error("invalid SF_LEDGER");
  const ledgerPath = rawLedger ? path.resolve(rawLedger) : path.join(sandbox.factoryDir, "evidence", "ledger.jsonl");

  const runBudgetUsd = resolveRunBudgetUsd(env);
  const parsedFlags = parseCliFlags(argv);
  const role = String(env.SF_ROLE || "").trim().toLowerCase();
  const sessionId = String(env.NOODLE_SESSION_ID || "").trim();
  const ticket = String(env.SF_TICKET || sessionId || normProvider).trim();
  const model = String(parsedFlags.model || env.NOODLE_MODEL || "").trim();

  let emptyDir = null;
  let worktree = "";
  let readOnly = true;
  if (isMeta) {
    emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-agent-empty-"));
    fs.chmodSync(emptyDir, 0o755);
    worktree = emptyDir;
    readOnly = true;
  } else {
    const rawWorktree = String(env.NOODLE_WORKTREE || cwd);
    readOnly = resolveReadOnly({
      argv,
      worktree: fs.existsSync(rawWorktree) ? fs.realpathSync(rawWorktree) : rawWorktree,
      role,
      readonlyEnv: env.SF_READONLY || "",
      sessionId,
    });
    worktree = validateWorktreePath(rawWorktree, {
      factoryDir: sandbox.factoryDir,
      secretsDir: sandbox.secretsDir,
      homeDir: deps.homeDir || os.homedir(),
      readOnly,
    });
    readOnly = resolveReadOnly({ argv, worktree, role, readonlyEnv: env.SF_READONLY || "", sessionId });
  }

  let capUsd = resolveSessionCapUsd({
    cliCap: parsedFlags.maxBudgetUsd,
    envCap: env.SF_TICKET_BUDGET_USD,
    runBudgetUsd,
  });

  let reservationId = null;
  let authSessionDir = null;
  let watchdogChild = null;
  let heartbeatTimer = null;
  let heartbeatInFlight = null;
  let rawLogFd = null;
  let finalizePromise = null;
  let containerName = null;
  let podmanChild = null;
  let podmanSpawned = false;
  let signalReceived = null;

  const cleanupTemp = () => {
    if (watchdogChild && watchdogChild.pid) {
      try { process.kill(watchdogChild.pid, "SIGTERM"); } catch {}
      watchdogChild = null;
    }
    if (rawLogFd !== null) {
      try { fs.closeSync(rawLogFd); } catch {}
      rawLogFd = null;
    }
    if (authSessionDir) {
      try { fs.rmSync(authSessionDir, { recursive: true, force: true }); } catch {}
      authSessionDir = null;
    }
    if (emptyDir) {
      try { fs.rmSync(emptyDir, { recursive: true, force: true }); } catch {}
      emptyDir = null;
    }
  };

  const finalizeOnce = ({ usd, tokens, estimated, exitCode }) => {
    if (finalizePromise) return finalizePromise;
    finalizePromise = (async () => {
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      if (heartbeatInFlight) {
        await Promise.race([heartbeatInFlight, new Promise((r) => setTimeout(r, 5000))]);
        heartbeatInFlight = null;
      }
      if (!reservationId) return { ok: true };
      const recArgs = [
        "--ledger", ledgerPath,
        "--record",
        "--reservation-id", reservationId,
        "--est-usd", Number(usd).toFixed(6),
        "--tokens", String(tokens || 0),
        "--ticket", ticket,
        "--cli", normProvider,
        "--model", model || "default",
        "--role", role || (readOnly ? "readonly" : "worker"),
        "--exit-code", String(exitCode),
      ];
      if (estimated) recArgs.push("--estimated");
      const rec = spawnLedgerSync(sandbox.factoryDir, recArgs, env);
      if (rec.status !== 0) {
        stderr.write("ledger record failed (exit " + rec.status + "): " + (rec.stderr || rec.stdout).trim() + "\n");
        return { ok: false };
      }
      return { ok: true };
    })();
    return finalizePromise;
  };

  const sigNums = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
  const handlers = {};
  const installSignals = () => {
    if (deps.skipSignalHandlers) return;
    for (const [sig, num] of Object.entries(sigNums)) {
      handlers[sig] = () => {
        if (signalReceived) return;
        signalReceived = { sig, num };
        const child = podmanChild;
        if (child) {
          try { child.kill("SIGTERM"); } catch {}
          setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 1500).unref?.();
        }
        const waitChild = child
          ? Promise.race([
              new Promise((r) => child.once("close", r)),
              new Promise((r) => setTimeout(r, 3000)),
            ])
          : Promise.resolve();
        waitChild
          .then(() => {
            if (containerName && podmanSpawned) killContainer(containerName);
            const charge = podmanSpawned ? capUsd : 0;
            return finalizeOnce({ usd: charge, tokens: 0, estimated: podmanSpawned, exitCode: 128 + num });
          })
          .finally(() => {
            cleanupTemp();
            process.exit(128 + num);
          });
      };
      process.on(sig, handlers[sig]);
    }
  };
  const removeSignals = () => {
    for (const [sig, fn] of Object.entries(handlers)) process.removeListener(sig, fn);
  };

  try {
    installSignals();

    // Step 1: pre-spawn budget reservation / fork claim.
    const forkClaim = !isMeta ? String(env.SF_FORK_RESERVATION || "").trim() : "";
    if (!isMeta && !forkClaim && !(capUsd >= 0.01)) {
      stderr.write("budget exceeded: session cap must be >= $0.01 (got " + capUsd + ")\n");
      return 2;
    }
    let reserveRes;
    if (forkClaim) {
      reserveRes = spawnLedgerSync(sandbox.factoryDir, [
        "--ledger", ledgerPath,
        "--budget-usd", String(runBudgetUsd),
        "--claim", forkClaim,
      ], env);
    } else {
      reserveRes = spawnLedgerSync(sandbox.factoryDir, [
        "--ledger", ledgerPath,
        "--budget-usd", String(runBudgetUsd),
        "--est-usd", capUsd.toFixed(4),
        "--ticket", ticket,
        "--cli", normProvider,
        "--model", model || "default",
        "--reserve",
      ], env);
    }
    const parsedReserve = parseJsonTail(reserveRes.stdout);
    if (reserveRes.status !== 0 || !parsedReserve || !parsedReserve.ok) {
      const reason = (parsedReserve && parsedReserve.reason) || (reserveRes.stderr || reserveRes.stdout).trim() || "budget refused";
      stderr.write("budget exceeded: " + reason + "\n");
      return 2;
    }
    reservationId = forkClaim || parsedReserve.id;
    if (forkClaim && Number.isFinite(Number(parsedReserve.estUsd)) && Number(parsedReserve.estUsd) > 0) {
      capUsd = Math.min(Number(parsedReserve.estUsd), runBudgetUsd);
    }

    // Step 2: stage auth (lstat 0700 + stale sweep + ErrProviderAuthMissing).
    const authBase = deps.authBase || path.join(os.tmpdir(), "sf-agent-auth-" + (process.getuid ? process.getuid() : 0));
    let authMounts;
    try {
      const staged = stageAuth({
        provider: normProvider,
        secretsDir: sandbox.secretsDir,
        authBase,
        uid: deps.uid ?? (process.getuid ? process.getuid() : 0),
        isMeta,
      });
      authSessionDir = staged.sessionDir;
      authMounts = staged.mounts;
    } catch (err) {
      await finalizeOnce({ usd: 0, tokens: 0, estimated: false, exitCode: 1 });
      stderr.write((err instanceof ProviderAuthMissingError ? err.message : "stage auth failed: " + err.message) + "\n");
      return 1;
    }

    // Step 3: secrets masking mounts when worktree contains secrets/.
    let maskMounts = [];
    if (!isMeta) {
      if (!emptyDir) {
        emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-agent-empty-"));
        fs.chmodSync(emptyDir, 0o755);
      }
      maskMounts = collectSecretMaskMounts(worktree, { secretsDir: sandbox.secretsDir, emptyDir });
    }

    // Step 4: open raw log (0600) if SF_AGENT_RAW_LOG is set.
    const rawLogPath = String(env.SF_AGENT_RAW_LOG || "").trim();
    if (rawLogPath) {
      fs.mkdirSync(path.dirname(path.resolve(rawLogPath)), { recursive: true });
      rawLogFd = fs.openSync(rawLogPath, "w", 0o600);
      fs.chmodSync(rawLogPath, 0o600);
    }

    // Step 5: start async heartbeat + orphan sweep + detached watchdog.
    if (enableOrphanSweep) sweepOrphanContainers(podmanBin);
    containerName = "sf-noodle-" + sanitizePodmanName(ticket) + "-" + process.pid + "-" + crypto.randomBytes(3).toString("hex");

    if (heartbeatMs > 0) {
      heartbeatTimer = setInterval(() => {
        if (heartbeatInFlight || finalizePromise) return;
        heartbeatInFlight = spawnLedgerAsync(sandbox.factoryDir, ["--ledger", ledgerPath, "--refresh", reservationId], env)
          .then((res) => {
            if (res.status !== 0) stderr.write("WARN wrapper heartbeat refresh failed: " + (res.stderr || res.stdout).trim() + "\n");
          })
          .finally(() => { heartbeatInFlight = null; });
      }, heartbeatMs);
      heartbeatTimer.unref?.();
    }

    if (enableWatchdog) {
      watchdogChild = spawn(process.execPath, [SANDBOX_PATH, "--watchdog", String(process.pid), containerName, authSessionDir || "", podmanBin], {
        detached: true,
        stdio: "ignore",
      });
      watchdogChild.unref?.();
    }

    const forwardedArgs = rewriteProviderArgs({
      provider: normProvider,
      argv,
      readOnly,
      capUsd,
      isMeta,
      modelEnv: env.NOODLE_MODEL || "",
    });
    const workMount = worktree + ":/work:" + (readOnly ? "ro,Z" : "Z");
    const podmanArgs = buildPodmanArgs({
      containerName,
      network: sandbox.network,
      image: sandbox.image,
      workMount,
      maskMounts,
      authMounts,
      provider: normProvider,
      model,
      reasoningLevel: String(env.NOODLE_REASONING_LEVEL || "").trim(),
      sessionId,
      interactive: !stdinIsTTY,
      timeoutSec: sandbox.timeoutSec,
      forwardedArgs,
    });

    // Yield once so any SIGTERM delivered during synchronous setup runs before Podman spawns (B1).
    await new Promise((r) => setImmediate(r));
    if (signalReceived) {
      await finalizeOnce({ usd: 0, tokens: 0, estimated: false, exitCode: 128 + signalReceived.num });
      return 128 + signalReceived.num;
    }

    // Step 6: spawn Podman and stream stdout/stderr separately.
    const acc = createCostAccumulator(normProvider);
    const decoder = new StringDecoder("utf8");
    let lineBuf = "";
    let lineOversize = false;
    const writeRawLine = (line) => {
      if (rawLogFd === null) return;
      try { fs.writeSync(rawLogFd, redactRawLine(line) + "\n"); } catch {}
    };
    const feedStdout = (chunk) => {
      stdout.write(chunk);
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      let start = 0;
      for (let i = 0; i < text.length; i++) {
        if (text[i] === "\n") {
          const piece = text.slice(start, i);
          if (lineOversize) {
            writeRawLine("x".repeat(MAX_RAW_LINE_BYTES + 1));
            acc.markTruncated();
          } else {
            const fullLine = lineBuf + piece;
            acc.pushLine(fullLine);
            writeRawLine(fullLine);
          }
          lineBuf = "";
          lineOversize = false;
          start = i + 1;
        }
      }
      const rem = text.slice(start);
      if (rem) {
        if (lineOversize || Buffer.byteLength(lineBuf, "utf8") + Buffer.byteLength(rem, "utf8") > MAX_RAW_LINE_BYTES) {
          lineOversize = true;
          lineBuf = "";
          acc.markTruncated();
        } else {
          lineBuf += rem;
        }
      }
    };

    const { exitCode, spawnError } = await new Promise((resolve) => {
      podmanSpawned = true;
      const child = spawnPodman(podmanArgs, {
        stdio: [stdinIsTTY ? "ignore" : "inherit", "pipe", "pipe"],
      });
      podmanChild = child;
      let settled = false;
      child.stdout?.on("data", feedStdout);
      child.stderr?.on("data", (d) => stderr.write(d));
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        stderr.write("podman spawn failed: " + err.message + "\n");
        resolve({ exitCode: 1, spawnError: true });
      });
      child.on("close", (code, sig) => {
        if (settled) return;
        settled = true;
        resolve({ exitCode: code != null ? code : (sig ? 128 + (sigNums[sig] || 1) : 1), spawnError: false });
      });
    });

    const tailText = decoder.end();
    if (tailText && !lineOversize) lineBuf += tailText;
    if (lineOversize) {
      writeRawLine("x".repeat(MAX_RAW_LINE_BYTES + 1));
      acc.markTruncated();
    } else if (lineBuf) {
      acc.pushLine(lineBuf);
      writeRawLine(lineBuf);
    }

    const cost = acc.finalize({ capUsd, exitCode, isMeta, spawnError });
    const rec = await finalizeOnce({ usd: cost.usd, tokens: cost.tokens, estimated: cost.estimated, exitCode });
    if (!rec.ok) return exitCode || 1;
    return exitCode;
  } catch (err) {
    if (reservationId && !finalizePromise) {
      await finalizeOnce({ usd: podmanSpawned ? capUsd : 0, tokens: 0, estimated: podmanSpawned, exitCode: 1 });
    }
    throw err;
  } finally {
    removeSignals();
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    cleanupTemp();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const [provider, ...rest] = process.argv.slice(2);
  runAgentWrapper(provider, rest)
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write("sf-agent-wrapper: " + (err && err.message ? err.message : String(err)) + "\n");
      process.exit(2);
    });
}
