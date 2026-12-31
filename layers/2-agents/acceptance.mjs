#!/usr/bin/env node
// Spec acceptance (layer 1 intent -> final check): a deterministic checker for a
// machine-checkable checklist that the lead derives from SPEC.md.
// Checklist: { "items": [ { "id", "kind", ...fields } ] }
// kinds:
//   file            { path }                         path exists in the repo
//   compose-service { file?, service, commandIncludes? }  service defined in compose file
//   source-includes { path, text }                   text occurs in a file or anywhere under a directory
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const KINDS = new Set(["file", "compose-service", "source-includes", "command"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "evidence", "spec"]);

export function parseChecklist(text) {
  const raw = String(text || "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("checklist: no JSON object found");
  const obj = JSON.parse(raw.slice(start, end + 1));
  if (!obj || !Array.isArray(obj.items) || obj.items.length === 0) {
    throw new Error("checklist: items must be a non-empty array");
  }
  const ids = new Set();
  for (const it of obj.items) {
    if (!it || typeof it.id !== "string" || !it.id) throw new Error("checklist: item without id");
    if (ids.has(it.id)) throw new Error("checklist: duplicate id " + it.id);
    ids.add(it.id);
    const kind = it.kind || it.type;
    it.kind = kind;
    if (!KINDS.has(kind)) throw new Error("checklist: " + it.id + " has unknown kind " + JSON.stringify(kind));
    if (kind === "compose-service") {
      if (typeof it.service !== "string" || !it.service) throw new Error("checklist: " + it.id + " needs service");
    } else if (kind === "command") {
      if (typeof it.run !== "string" || !it.run.trim()) throw new Error("checklist: " + it.id + " needs run command");
      const exp = it.expect == null ? "exit 0" : String(it.expect);
      if (!/^exit\s+\d+$/i.test(exp.trim())) throw new Error("checklist: " + it.id + " invalid expect " + JSON.stringify(exp));
    } else if (typeof it.path !== "string" || !it.path) {
      throw new Error("checklist: " + it.id + " needs path");
    }
    if (kind === "source-includes" && (typeof it.text !== "string" || !it.text)) {
      throw new Error("checklist: " + it.id + " needs text");
    }
  }
  return obj;
}

function safeJoin(repo, rel) {
  const full = path.resolve(repo, rel);
  if (full !== path.resolve(repo) && !full.startsWith(path.resolve(repo) + path.sep)) {
    throw new Error("path escapes repo: " + rel);
  }
  return full;
}

function composeServices(text) {
  const services = new Map();
  let inServices = false;
  let current = null;
  for (const line of text.split("\n")) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^services:\s*(#.*)?$/.test(line)) { inServices = true; current = null; continue; }
    if (/^\S/.test(line)) { inServices = false; current = null; continue; }
    if (!inServices) continue;
    const svc = line.match(/^  ([A-Za-z0-9_.-]+):\s*(#.*)?$/);
    if (svc) { current = svc[1]; services.set(current, []); continue; }
    if (current) services.get(current).push(line);
  }
  return services;
}

function findComposeFile(repo, explicit) {
  const names = explicit ? [explicit] : ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];
  for (const n of names) {
    const p = safeJoin(repo, n);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function dirContains(dir, text) {
  for (const name of fs.readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      if (dirContains(p, text)) return true;
    } else if (st.isFile() && st.size < 8 * 1024 * 1024) {
      if (fs.readFileSync(p, "utf8").includes(text)) return true;
    }
  }
  return false;
}

function runCommandInContainer(repo, cmd, timeoutMs) {
  const name = ("sf-acc-" + process.pid + "-" + Date.now()).slice(0, 56);
  let r = spawnSync("podman", [
    "run", "--rm", "--name", name, "--network", "sf",
    "--userns", "keep-id", "--user", "1000:1000",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=1g",
    "-v", path.resolve(repo) + ":/work:Z",
    "-w", "/work",
    "localhost/sf-factory:local",
    "sh", "-c", cmd,
  ], { encoding: "utf8", timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 });
  // Inside a gate container there is no podman: the command already runs isolated, so run it directly.
  if (r.error && r.error.code === "ENOENT") {
    r = spawnSync("sh", ["-c", cmd], { cwd: path.resolve(repo), encoding: "utf8", timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 });
  }
  const timedOut = Boolean(r.error && r.error.code === "ETIMEDOUT");
  if (timedOut) spawnSync("podman", ["rm", "-f", name], { encoding: "utf8", timeout: 15000 });
  return { code: timedOut ? 124 : (r.status ?? 1), timedOut, output: ((r.stdout || "") + "\n" + (r.stderr || "")).trim() };
}
export function checkItem(repo, it, options = {}) {
  if (it.kind === "command") {
    const exp = String(it.expect || "exit 0").trim();
    const expectedCode = Number(exp.match(/^exit\s+(\d+)$/i)[1]);
    const timeoutMs = Number(it.timeoutMs) > 0 ? Math.floor(Number(it.timeoutMs)) : (Number(options.timeoutMs) > 0 ? Math.floor(Number(options.timeoutMs)) : 900000);
    const res = typeof options.runCommand === "function" ? options.runCommand(it.run, timeoutMs) : runCommandInContainer(repo, it.run, timeoutMs);
    if (res.timedOut) return "command timed out after " + timeoutMs + "ms: " + it.run;
    if (res.code !== expectedCode) {
      return "command exited " + res.code + " (expected " + expectedCode + "): " + it.run + (res.output ? " — " + res.output.slice(0, 200) : "");
    }
    return null;
  }
  if (it.kind === "file") {
    return fs.existsSync(safeJoin(repo, it.path)) ? null : "missing file " + it.path;
  }
  if (it.kind === "compose-service") {
    const file = findComposeFile(repo, it.file);
    if (!file) return "no compose file";
    const services = composeServices(fs.readFileSync(file, "utf8"));
    if (!services.has(it.service)) {
      return "compose service '" + it.service + "' missing (found: " + ([...services.keys()].join(", ") || "none") + ")";
    }
    if (it.commandIncludes && !services.get(it.service).join("\n").includes(it.commandIncludes)) {
      return "compose service '" + it.service + "' does not reference " + it.commandIncludes;
    }
    return null;
  }
  const p = safeJoin(repo, it.path);
  if (!fs.existsSync(p)) return "missing path " + it.path;
  const st = fs.statSync(p);
  const found = st.isDirectory() ? dirContains(p, it.text) : fs.readFileSync(p, "utf8").includes(it.text);
  return found ? null : JSON.stringify(it.text) + " not found in " + it.path;
}

export function checkAcceptance(repo, checklist, options = {}) {
  return checklist.items.map((it) => {
    let reason;
    try { reason = checkItem(repo, it, options); } catch (err) { reason = err.message; }
    return { id: it.id, kind: it.kind, ok: reason === null, reason };
  });
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

if (import.meta.url === "file://" + process.argv[1]) {
  const repo = path.resolve(arg("--repo", process.cwd()));
  const checklistPath = arg("--checklist", null);
  if (!checklistPath) {
    console.error("usage: acceptance.mjs --repo <dir> --checklist <file>");
    process.exit(2);
  }
  let checklist;
  try {
    checklist = parseChecklist(fs.readFileSync(checklistPath, "utf8"));
  } catch (err) {
    console.error("ACCEPTANCE ERROR: " + err.message);
    process.exit(2);
  }
  const results = checkAcceptance(repo, checklist);
  for (const r of results) {
    console.log((r.ok ? "PASS " : "FAIL ") + r.id + " [" + r.kind + "]" + (r.ok ? "" : ": " + r.reason));
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length === 0) {
    console.log("ACCEPTANCE: PASS " + results.length + "/" + results.length);
    process.exit(0);
  }
  console.log("ACCEPTANCE: FAIL " + failed.length + "/" + results.length + " missing: " + failed.map((r) => r.id).join(", "));
  process.exit(1);
}
