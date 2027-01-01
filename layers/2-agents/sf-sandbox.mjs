#!/usr/bin/env node
// Thin rootless Podman sandbox for agent wrappers (claude, codex).
// Owns isolation, fail-closed read-only mounts (I5), auth staging (lstat 0700),
// config path validation (I3), raw NDJSON redaction (N2), cost parsing, and SIGKILL watchdog.
// Intentionally has zero imports from ledger.mjs (Plan B separation).
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_IMAGE = "localhost/sf-agent:local";
export const DEFAULT_NETWORK = "sf";
export const DEFAULT_TIMEOUT_SEC = 1800;
export const MAX_TIMEOUT_SEC = 3600;
export const DEFAULT_CODEX_MODEL = "gpt-6.2-sol";
export const MAX_RAW_LINE_BYTES = 4 * 1024 * 1024;

const CODEX_USD_PER_1K = 0.015;
const CODEX_CACHED_USD_PER_1K = 0.0015;
const CODEX_MIN_USD = 0.05;

const META_ARGS = new Set(["--version", "-V", "--help", "-h"]);
const WRITABLE_TASKS = new Set(["execute"]);
const WRITABLE_EXPLICIT_ROLES = new Set(["execute", "worker"]);
const SENSITIVE_KEYS = new Set(["access_token", "accessToken", "refresh_token", "refreshToken", "id_token", "api_key", "apiKey"]);
const ALLOWED_IMAGE_RE = /^localhost\/sf-agent(:[a-zA-Z0-9._-]+)?$/;

export class ProviderAuthMissingError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProviderAuthMissingError";
  }
}

export function isMetaCommand(argv) {
  return Array.isArray(argv) && argv.length === 1 && META_ARGS.has(argv[0]);
}

export function sanitizePodmanName(s) {
  const cleaned = String(s || "").replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 32);
  return cleaned || "session";
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

// A linked git worktree has a regular .git file pointing to .../.git/worktrees/<name>
// whose back-reference file <gitdir>/gitdir resolves back to <dir>/.git.
export function isLinkedGitWorktree(dir) {
  try {
    const dotGit = path.join(dir, ".git");
    const st = fs.lstatSync(dotGit);
    if (!st.isFile()) return false;
    const raw = fs.readFileSync(dotGit, "utf8").split("\n")[0].trim();
    if (!raw.startsWith("gitdir:")) return false;
    const target = raw.slice("gitdir:".length).trim();
    if (!target) return false;
    const resolvedGitDir = fs.realpathSync(path.resolve(dir, target));
    const sep = path.sep;
    if (!resolvedGitDir.includes(sep + ".git" + sep + "worktrees" + sep)) return false;
    const backRefPath = path.join(resolvedGitDir, "gitdir");
    if (!fs.existsSync(backRefPath)) return false;
    const backRef = fs.readFileSync(backRefPath, "utf8").trim();
    const resolvedBackRef = fs.realpathSync(path.resolve(resolvedGitDir, backRef));
    return resolvedBackRef === fs.realpathSync(dotGit);
  } catch {
    return false;
  }
}

// Parses the task key from upstream noodle's generated session ID:
//   schedule-YYYYMMDD-HHMMSS-<hex>
//   <order>-<stageIndex>-<taskKey>-YYYYMMDD-HHMMSS-<hex>
// Returns null if unparseable or possibly truncated (>= 47 chars, since SanitizeToken caps at 48).
export function parseSessionTask(sessionId) {
  const s = String(sessionId || "").trim();
  if (!s) return null;
  const base = s.replace(/-\d{8}-\d{6}-[0-9a-f]+$/i, "");
  if (!base || base.length >= 47) return null;
  const m = base.match(/^.*-\d+-([a-z0-9_-]+)$/i);
  if (m) return m[1].toLowerCase();
  if (/^[a-z0-9_-]+$/i.test(base)) return base.toLowerCase();
  return null;
}

// I5: fail-closed read-only determination.
// Write access (/work:Z) is granted ONLY when:
//  1. not a meta command (--version/-V/--help/-h)
//  2. SF_READONLY !== "1" (SF_READONLY=0 never downgrades)
//  3. worktree is a verified linked git worktree
//  4. sessionId parses to an allowlisted writable task (and explicit role, if set, is writable),
//     OR sessionId is absent and explicit role is allowlisted writable.
export function resolveReadOnly({ argv = [], worktree = "", role = "", readonlyEnv = "", sessionId = "" }) {
  if (isMetaCommand(argv)) return true;
  if (String(readonlyEnv || "").trim() === "1") return true;
  if (!worktree || !isLinkedGitWorktree(worktree)) return true;
  const normRole = String(role || "").trim().toLowerCase();
  const sid = String(sessionId || "").trim();
  if (sid) {
    const task = parseSessionTask(sid);
    if (!task || !WRITABLE_TASKS.has(task)) return true;
    if (normRole && !WRITABLE_EXPLICIT_ROLES.has(normRole)) return true;
    return false;
  }
  return !WRITABLE_EXPLICIT_ROLES.has(normRole);
}

function isSameOrChild(candidate, parent) {
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isStrictAncestor(candidate, target) {
  const rel = path.relative(candidate, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function validateWorktreePath(rawPath, { factoryDir, secretsDir, homeDir = os.homedir(), readOnly = true }) {
  if (!rawPath || typeof rawPath !== "string") throw new Error("worktree path is required");
  if (/[:,\0\r\n]/.test(rawPath)) throw new Error("worktree path contains forbidden characters (: , NUL CR LF): " + rawPath);
  let resolved;
  try {
    resolved = fs.realpathSync(rawPath);
  } catch {
    throw new Error("worktree path does not exist: " + rawPath);
  }
  if (!path.isAbsolute(resolved) || /[:,\0\r\n]/.test(resolved)) {
    throw new Error("resolved worktree path is invalid: " + resolved);
  }
  if (!fs.statSync(resolved).isDirectory()) throw new Error("worktree path is not a directory: " + resolved);

  const forbidden = new Set(["/", "/etc", "/root", "/var"]);
  try { forbidden.add(fs.realpathSync(homeDir)); } catch {}
  if (forbidden.has(resolved)) throw new Error("refusing to mount sensitive host directory: " + resolved);

  const resolvedFactory = fs.realpathSync(factoryDir);
  const resolvedSecrets = fs.existsSync(secretsDir) ? fs.realpathSync(secretsDir) : path.resolve(secretsDir);
  if (isSameOrChild(resolved, resolvedSecrets)) {
    throw new Error("refusing to mount secrets directory: " + resolved);
  }
  if (isStrictAncestor(resolved, resolvedFactory) || isStrictAncestor(resolved, resolvedSecrets)) {
    if (resolved !== resolvedFactory) {
      throw new Error("refusing to mount ancestor of factory/secrets: " + resolved);
    }
  }
  if (resolved === resolvedFactory && !readOnly) {
    throw new Error("refusing writable mount of factory root: " + resolved);
  }
  if (!fs.existsSync(path.join(resolved, ".git"))) {
    throw new Error("worktree path is not a git checkout (missing .git): " + resolved);
  }
  return resolved;
}

export function collectSecretMaskMounts(worktree, { secretsDir, emptyDir }) {
  const mounts = [];
  const targets = new Set([path.join(worktree, "secrets")]);
  if (secretsDir) targets.add(path.resolve(secretsDir));
  const seenRel = new Set();
  for (const t of targets) {
    if (!fs.existsSync(t)) continue;
    let realT;
    try { realT = fs.realpathSync(t); } catch { continue; }
    const rel = path.relative(worktree, realT);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    if (seenRel.has(rel)) continue;
    seenRel.add(rel);
    mounts.push("-v", emptyDir + ":/work/" + rel.split(path.sep).join("/") + ":ro,Z");
  }
  return mounts;
}

export function validateSandboxConfig({ env = process.env, factoryDir, secretsDirOverride = null }) {
  const resolvedFactory = fs.realpathSync(factoryDir);
  const netEnv = String(env.SF_AGENT_NETWORK ?? "").trim();
  if (netEnv && netEnv !== DEFAULT_NETWORK) {
    throw new Error("forbidden SF_AGENT_NETWORK (only 'sf' allowed): " + netEnv);
  }
  const imageEnv = String(env.SF_AGENT_IMAGE ?? "").trim();
  const image = imageEnv || DEFAULT_IMAGE;
  if (!ALLOWED_IMAGE_RE.test(image)) {
    throw new Error("forbidden SF_AGENT_IMAGE: " + image);
  }
  let secretsDir;
  if (secretsDirOverride != null) {
    secretsDir = path.resolve(secretsDirOverride);
  } else {
    const secEnv = String(env.SF_SECRETS_DIR ?? "").trim();
    if (secEnv) {
      const candidate = fs.existsSync(secEnv) ? fs.realpathSync(secEnv) : path.resolve(secEnv);
      if (!isSameOrChild(candidate, resolvedFactory) || candidate === resolvedFactory) {
        throw new Error("SF_SECRETS_DIR must resolve strictly inside factoryDir: " + candidate);
      }
      secretsDir = candidate;
    } else {
      secretsDir = path.join(resolvedFactory, "secrets");
    }
  }
  const rawTimeout = env.SF_SESSION_TIMEOUT_SEC;
  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  if (rawTimeout != null && String(rawTimeout).trim() !== "") {
    const n = Number(rawTimeout);
    if (!Number.isInteger(n) || n < 1 || n > MAX_TIMEOUT_SEC) {
      throw new Error("SF_SESSION_TIMEOUT_SEC must be an integer in 1.." + MAX_TIMEOUT_SEC + ": " + rawTimeout);
    }
    timeoutSec = n;
  }
  return { network: DEFAULT_NETWORK, image, secretsDir, timeoutSec, factoryDir: resolvedFactory };
}

export function parseCliFlags(argv) {
  let maxBudgetUsd = null;
  let model = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") break;
    if (a === "--max-budget-usd" && i + 1 < argv.length) {
      maxBudgetUsd = Number(argv[++i]);
    } else if (a.startsWith("--max-budget-usd=")) {
      maxBudgetUsd = Number(a.slice("--max-budget-usd=".length));
    } else if ((a === "--model" || a === "-m") && i + 1 < argv.length) {
      model = String(argv[++i]);
    } else if (a.startsWith("--model=")) {
      model = a.slice("--model=".length);
    }
  }
  return { maxBudgetUsd, model };
}

export function rewriteProviderArgs({ provider, argv, readOnly, capUsd, isMeta, modelEnv = "" }) {
  if (isMeta) return [...argv];
  const sep = argv.indexOf("--");
  const head = sep === -1 ? [...argv] : argv.slice(0, sep);
  const tail = sep === -1 ? [] : argv.slice(sep);

  if (provider === "claude") {
    const out = [];
    for (let i = 0; i < head.length; i++) {
      const a = head[i];
      if (a === "--max-budget-usd") { i++; continue; }
      if (a.startsWith("--max-budget-usd=")) continue;
      if (readOnly) {
        if (a === "--dangerously-skip-permissions" || a === "--allow-dangerously-skip-permissions") continue;
        if (a === "--permission-mode") { i++; continue; }
        if (a.startsWith("--permission-mode=")) continue;
      }
      out.push(a);
    }
    const floored = Math.floor(Number(capUsd) * 100) / 100;
    const prefix = ["--max-budget-usd", floored.toFixed(2)];
    if (readOnly) prefix.push("--permission-mode", "plan");
    return [...prefix, ...out, ...tail];
  }

  if (provider === "codex") {
    const parsed = parseCliFlags(head);
    if (!parsed.model) {
      const targetModel = String(modelEnv || "").trim() || DEFAULT_CODEX_MODEL;
      const out = [...head];
      if (out[0] === "exec") out.splice(1, 0, "-m", targetModel);
      else out.unshift("-m", targetModel);
      return [...out, ...tail];
    }
  }
  return [...argv];
}

export function ensureAuthBase(authBase, uid = process.getuid ? process.getuid() : 0) {
  if (!fs.existsSync(authBase)) {
    fs.mkdirSync(authBase, { mode: 0o700 });
    fs.chmodSync(authBase, 0o700);
  }
  const st = fs.lstatSync(authBase);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error("auth base must be a real directory (not a symlink): " + authBase);
  }
  if (st.uid !== uid) {
    throw new Error("auth base has unexpected owner uid=" + st.uid + " (expected " + uid + "): " + authBase);
  }
  if ((st.mode & 0o777) !== 0o700) {
    throw new Error("auth base permissions must be 0700 (got 0" + (st.mode & 0o777).toString(8) + "): " + authBase);
  }
}

export function sweepStaleAuthDirs(authBase) {
  if (!fs.existsSync(authBase)) return;
  for (const name of fs.readdirSync(authBase)) {
    const m = name.match(/^pid-(\d+)-/);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid || isPidAlive(pid)) continue;
    fs.rmSync(path.join(authBase, name), { recursive: true, force: true });
  }
}

export function stageAuth({ provider, secretsDir, authBase, uid = process.getuid ? process.getuid() : 0, isMeta = false }) {
  ensureAuthBase(authBase, uid);
  sweepStaleAuthDirs(authBase);
  const sessionDir = path.join(authBase, "pid-" + process.pid + "-" + crypto.randomBytes(4).toString("hex"));
  fs.mkdirSync(sessionDir, { mode: 0o700 });
  const mounts = [];
  if (provider === "claude") {
    const src = path.join(secretsDir, "claude", ".credentials.json");
    if (fs.existsSync(src)) {
      const dstDir = path.join(sessionDir, ".claude");
      fs.mkdirSync(dstDir, { mode: 0o700 });
      fs.writeFileSync(path.join(dstDir, ".credentials.json"), fs.readFileSync(src), { mode: 0o600 });
      mounts.push("-v", dstDir + ":/home/node/.claude:Z");
    }
  } else if (provider === "codex") {
    const src = path.join(secretsDir, "codex", "auth.json");
    if (fs.existsSync(src)) {
      const dstDir = path.join(sessionDir, ".codex");
      fs.mkdirSync(dstDir, { mode: 0o700 });
      fs.writeFileSync(path.join(dstDir, "auth.json"), fs.readFileSync(src), { mode: 0o600 });
      mounts.push("-v", dstDir + ":/home/node/.codex:Z");
    } else if (!isMeta) {
      fs.rmSync(sessionDir, { recursive: true, force: true });
      throw new ProviderAuthMissingError("provider auth missing: codex auth not staged (missing " + src + ")");
    }
  }
  return { sessionDir, mounts };
}

export function buildPodmanArgs({
  containerName,
  network = DEFAULT_NETWORK,
  image = DEFAULT_IMAGE,
  workMount,
  maskMounts = [],
  authMounts = [],
  provider,
  model = "",
  reasoningLevel = "",
  sessionId = "",
  interactive = false,
  timeoutSec = DEFAULT_TIMEOUT_SEC,
  forwardedArgs = [],
}) {
  const args = ["run", "--rm"];
  if (interactive) args.push("-i");
  args.push(
    "--name", containerName,
    "--label", "sf.wrapper=1",
    "--label", "sf.wrapper.pid=" + String(process.pid),
    "--timeout", String(timeoutSec),
    "--network", network,
    "--userns", "keep-id",
    "--user", "1000:1000",
    "-e", "HOME=/home/node",
    "-e", "NOODLE_WORKTREE=/work",
    "-e", "NOODLE_PROVIDER=" + provider,
    "-e", "NOODLE_MODEL=" + String(model || ""),
  );
  if (reasoningLevel) args.push("-e", "NOODLE_REASONING_LEVEL=" + reasoningLevel);
  if (sessionId) args.push("-e", "NOODLE_SESSION_ID=" + sessionId);
  args.push("-v", workMount, ...maskMounts, ...authMounts, "-w", "/work", image, provider, ...forwardedArgs);
  return args;
}

// N2: Redact secrets on each NDJSON line before writing SF_AGENT_RAW_LOG.
// Mirrors noodle/cmd_dispatch.go redactRawSecrets (decodes JSON strings so tokens after \n are caught).
export function redactSecretText(text) {
  return String(text || "")
    .replace(/(?:\b|(?<=\\[nrt]))\d{8,11}:[A-Za-z0-9_-]{30,50}\b/g, "[REDACTED]")
    .replace(/(?:\b|(?<=\\[nrt]))(sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|xai-[A-Za-z0-9_-]{20,})\b/g, "[REDACTED]")
    .replace(/(Authorization:\s*Bearer\s+)[^\s"']+/gi, "$1[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]");
}

function redactJsonValue(v) {
  if (typeof v === "string") return redactSecretText(v);
  if (Array.isArray(v)) return v.map(redactJsonValue);
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (SENSITIVE_KEYS.has(k) && typeof x === "string" && x.length > 0) out[k] = "[REDACTED]";
      else out[k] = redactJsonValue(x);
    }
    return out;
  }
  return v;
}

export function redactRawLine(line) {
  const s = String(line ?? "");
  if (Buffer.byteLength(s, "utf8") > MAX_RAW_LINE_BYTES) {
    return "[REDACTED: line exceeded 4 MiB limit]";
  }
  const t = s.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      return JSON.stringify(redactJsonValue(JSON.parse(t)));
    } catch {}
  }
  return redactSecretText(s);
}

export function createCostAccumulator(provider) {
  let claudeUsd = 0;
  let claudeSawCost = false;
  let codexTokens = 0;
  let codexCached = 0;
  let codexSawUsage = false;
  let lineTruncated = false;

  function pushLine(line) {
    const t = String(line || "").trim();
    if (!t || t[0] !== "{") return;
    let obj;
    try { obj = JSON.parse(t); } catch { return; }
    if (provider === "codex") {
      if (obj && obj.type === "turn.completed" && obj.usage) {
        codexSawUsage = true;
        const inp = Number(obj.usage.input_tokens || 0);
        const out = Number(obj.usage.output_tokens || 0);
        let c = Number(obj.usage.cached_input_tokens || 0);
        if (c < 0) c = 0;
        if (c > inp) c = inp;
        codexTokens += inp + out;
        codexCached += c;
      }
      return;
    }
    const a = obj && obj.total_cost_usd != null ? Number(obj.total_cost_usd) : NaN;
    const b = obj && obj.cost_usd != null ? Number(obj.cost_usd) : NaN;
    if (Number.isFinite(a)) { claudeSawCost = true; if (a > claudeUsd) claudeUsd = a; }
    if (Number.isFinite(b)) { claudeSawCost = true; if (b > claudeUsd) claudeUsd = b; }
  }

  return {
    pushLine,
    markTruncated() { lineTruncated = true; },
    finalize({ capUsd, exitCode, isMeta = false, spawnError = false }) {
      if (spawnError) return { usd: 0, tokens: 0, estimated: false };
      if (provider === "codex") {
        if (!codexSawUsage) {
          if (isMeta) return { usd: 0, tokens: 0, estimated: false };
          return { usd: capUsd, tokens: 0, estimated: true };
        }
        const rawUsd = ((codexTokens - codexCached) / 1000) * CODEX_USD_PER_1K + (codexCached / 1000) * CODEX_CACHED_USD_PER_1K;
        const usd = Math.max(CODEX_MIN_USD, rawUsd);
        return { usd, tokens: codexTokens, estimated: true };
      }
      if ((!claudeSawCost || ((exitCode !== 0 || lineTruncated) && claudeUsd === 0)) && !isMeta) {
        return { usd: capUsd, tokens: 0, estimated: true };
      }
      return { usd: claudeUsd, tokens: 0, estimated: false };
    },
  };
}

// Minimal TOML parser for .noodle.toml sections/keys needed by I3.
export function parseNoodleToml(text) {
  const out = {};
  let section = "";
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) { section = sec[1].trim(); continue; }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    let val = kv[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    const key = section ? section + "." + kv[1].trim() : kv[1].trim();
    out[key] = val;
  }
  return out;
}

function expandTildeStrict(p, homeDir) {
  const s = String(p || "").trim();
  if (s === "~" || s.startsWith("~/")) return path.join(homeDir, s.slice(1));
  return s;
}

// I3: verify .noodle.toml cannot silently fall back to host claude/codex binaries.
export function assertEffectiveNoodleConfig(configPath, expectedBinDir, { homeDir = os.homedir() } = {}) {
  const expectedClaude = fs.realpathSync(path.join(expectedBinDir, "claude"));
  const expectedCodex = fs.realpathSync(path.join(expectedBinDir, "codex"));
  fs.accessSync(expectedClaude, fs.constants.X_OK);
  fs.accessSync(expectedCodex, fs.constants.X_OK);

  const cfg = parseNoodleToml(fs.readFileSync(configPath, "utf8"));
  const runtime = String(cfg["runtime.default"] ?? "").trim().toLowerCase() || "process";
  if (runtime !== "process" && runtime !== "podman") {
    throw new Error("unknown runtime.default in " + configPath + ": " + runtime);
  }
  if (runtime === "podman") {
    return { ok: true, active: false, runtime: "podman", note: "wrappers ready; runtime.default is podman until D4" };
  }
  for (const [agent, expected] of [["claude", expectedClaude], ["codex", expectedCodex]]) {
    const raw = String(cfg["agents." + agent + ".path"] ?? "").trim();
    if (!raw) throw new Error("missing [agents." + agent + "].path in " + configPath + " while runtime.default is process");
    const expanded = expandTildeStrict(raw, homeDir);
    if (!path.isAbsolute(expanded)) {
      throw new Error("[agents." + agent + "].path must be absolute (or ~/...) so noodle never executes a worktree copy: " + raw);
    }
    const candidate = path.join(expanded, agent);
    if (!fs.existsSync(candidate)) {
      throw new Error("[agents." + agent + "].path does not contain executable " + agent + ": " + candidate);
    }
    fs.accessSync(candidate, fs.constants.X_OK);
    if (fs.realpathSync(candidate) !== expected) {
      throw new Error("[agents." + agent + "].path resolves to " + fs.realpathSync(candidate) + ", expected " + expected);
    }
  }
  return { ok: true, active: true, runtime: "process" };
}

export function sweepOrphanContainers(podmanBin = "podman") {
  const r = spawnSync(podmanBin, ["ps", "-a", "--filter", "label=sf.wrapper=1", "--format", "{{.Names}} {{index .Labels \"sf.wrapper.pid\"}}"], { encoding: "utf8", timeout: 5000 });
  if (r.status !== 0 || !r.stdout) return;
  for (const line of r.stdout.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const [name, pidStr] = parts;
    const pid = Number(pidStr);
    if (name && Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) {
      spawnSync(podmanBin, ["rm", "-f", "-t", "0", name], { stdio: "ignore", timeout: 5000 });
    }
  }
}

// Detached watchdog mode: polls wrapperPid; on death (e.g. ForceKill SIGKILL), removes container and authDir.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) && process.argv[2] === "--watchdog") {
  const wrapperPid = Number(process.argv[3]);
  const containerName = process.argv[4];
  const authDir = process.argv[5] || "";
  const podmanBin = process.argv[6] || "podman";
  const poll = setInterval(() => {
    if (isPidAlive(wrapperPid)) return;
    clearInterval(poll);
    let absentStreak = 0;
    for (let i = 0; i < 8; i++) {
      spawnSync(podmanBin, ["rm", "-f", "-t", "0", containerName], { encoding: "utf8", timeout: 5000 });
      const ps = spawnSync(podmanBin, ["ps", "-a", "--filter", "name=^" + containerName + "$", "--format", "{{.Names}}"], { encoding: "utf8", timeout: 5000 });
      if (ps.status === 0 && !String(ps.stdout || "").trim()) {
        absentStreak++;
        if (absentStreak >= 2) break;
      } else {
        absentStreak = 0;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
    if (authDir) {
      try { fs.rmSync(authDir, { recursive: true, force: true }); } catch {}
    }
    process.exit(0);
  }, 250);
}
