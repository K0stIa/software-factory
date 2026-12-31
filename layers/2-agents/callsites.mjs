import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const NOISE_SYMBOLS = new Set([
  "default", "index", "main", "get", "set", "run", "app", "req", "res",
  "data", "error", "value", "result", "type", "name", "item", "list",
  "config", "options", "opts", "args", "props", "state", "init", "test",
]);

const EXCLUDE_GLOBS = [
  "!.git/**",
  "!node_modules/**",
  "!dist/**",
  "!build/**",
  "!evidence/**",
  "!.worktrees/**",
  "!secrets/**",
  "!package-lock.json",
  "!*.lock",
];

/**
 * Extract changed files, exported symbols, HTTP routes, and message/event types
 * from a unified git diff. Inspects both removed (-) and added (+) lines so
 * renamed or removed interfaces are included.
 */
function scanInterfaces(line, symbols, routes, messages) {
  // 1. Exported symbols (JS/TS, CommonJS, Go, Python)
  const jsExport = /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]{2,})/.exec(line);
  if (jsExport && !NOISE_SYMBOLS.has(jsExport[1])) symbols.add(jsExport[1]);

  const cjsExport = /\b(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]{2,})\s*=/.exec(line);
  if (cjsExport && !NOISE_SYMBOLS.has(cjsExport[1])) symbols.add(cjsExport[1]);

  const goExport = /^\s*func\s+(?:\([^)]*\)\s+)?([A-Z][A-Za-z0-9_]{2,})\s*\(/.exec(line);
  if (goExport && !NOISE_SYMBOLS.has(goExport[1])) symbols.add(goExport[1]);

  const pyExport = /^\s*(?:def|class)\s+([A-Za-z][A-Za-z0-9_]{2,})\s*[:(]/.exec(line);
  if (pyExport && !pyExport[1].startsWith("_") && !NOISE_SYMBOLS.has(pyExport[1])) symbols.add(pyExport[1]);

  // 2. HTTP routes
  const routeMethod = /\.(?:get|post|put|patch|delete|use|route|all)\s*\(\s*["'\x60](\/[A-Za-z0-9_.:/{}-]{2,})["'\x60]/.exec(line);
  if (routeMethod) routes.add(routeMethod[1]);

  const apiPath = /["'\x60](\/api\/[A-Za-z0-9_.:/{}-]{2,})["'\x60]/.exec(line);
  if (apiPath) routes.add(apiPath[1]);

  // 3. Message / event formats
  const msgType = /\btype\s*:\s*["']([A-Za-z0-9_.:/-]{3,})["']/.exec(line);
  if (msgType && !NOISE_SYMBOLS.has(msgType[1])) messages.add(msgType[1]);

  const emitEvent = /\bemit\s*\(\s*["']([A-Za-z0-9_.:/-]{3,})["']/.exec(line);
  if (emitEvent && !NOISE_SYMBOLS.has(emitEvent[1])) messages.add(emitEvent[1]);
}

export function extractChangedInterfaces(diffText) {
  const changedFiles = new Set();
  const symbols = new Set();
  const routes = new Set();
  const messages = new Set();

  for (const rawLine of String(diffText || "").split(/\r?\n/)) {
    if (rawLine.startsWith("+++ b/")) {
      const f = rawLine.slice(6).trim();
      if (f && f !== "/dev/null") changedFiles.add(f);
      continue;
    }
    if (rawLine.startsWith("--- a/")) {
      const f = rawLine.slice(6).trim();
      if (f && f !== "/dev/null") changedFiles.add(f);
      continue;
    }
    if (rawLine.startsWith("+++") || rawLine.startsWith("---")) continue;
    if (!rawLine.startsWith("+") && !rawLine.startsWith("-")) continue;

    const line = rawLine.slice(1);

    scanInterfaces(line, symbols, routes, messages);
  }

  return {
    changedFiles: Array.from(changedFiles),
    symbols: Array.from(symbols),
    routes: Array.from(routes),
    messages: Array.from(messages),
  };
}

function searchRepo(repoRoot, needle, { word = false } = {}) {
  const rgArgs = [
    "--no-heading",
    "--line-number",
    "--color", "never",
    "--fixed-strings",
    ...(word ? ["--word-regexp"] : []),
    ...EXCLUDE_GLOBS.flatMap((g) => ["--glob", g]),
    "--",
    needle,
    ".",
  ];
  const r = spawnSync("rg", rgArgs, { cwd: repoRoot, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 10000 });
  if (!r.error) {
    return (r.stdout || "").split(/\r?\n/).filter(Boolean);
  }
  if (r.error.code !== "ENOENT") return [];
  const ggArgs = ["grep", "-n", "-F", ...(word ? ["-w"] : []), "--", needle];
  const g = spawnSync("git", ggArgs, { cwd: repoRoot, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 10000 });
  return (g.stdout || "").split(/\r?\n/).filter(Boolean);
}

function parseGrepHit(line) {
  const clean = line.startsWith("./") ? line.slice(2) : line;
  const m = /^([^:]+):(\d+):(.*)$/.exec(clean);
  if (!m) return null;
  return { file: m[1], line: Number(m[2]), snippet: m[3].trim().slice(0, 140) };
}

/**
 * Collect unchanged call sites in repoRoot for symbols, HTTP routes, and message formats
 * modified in diffText. Returns { targets, matches, text }.
 */
export function collectCallSites(repoRoot, diffText, {
  maxTargets = 15,
  maxHitsPerTarget = 8,
  maxChars = 6000,
} = {}) {
  const root = path.resolve(repoRoot);
  const extracted = extractChangedInterfaces(diffText);
  const changedSet = new Set(extracted.changedFiles);
  const symbolsInFiles = new Set(extracted.symbols);
  const routesInFiles = new Set(extracted.routes);
  const messagesInFiles = new Set(extracted.messages);
  // A body-only edit leaves the export/route declaration on a context line, so scan whole changed files.
  for (const f of extracted.changedFiles) {
    let content = "";
    try { content = fs.readFileSync(path.join(root, f), "utf8"); } catch { continue; }
    for (const line of content.split(/\r?\n/)) scanInterfaces(line, symbolsInFiles, routesInFiles, messagesInFiles);
  }

  const allTargets = [
    ...[...routesInFiles].map((v) => ({ kind: "route", value: v, word: false })),
    ...[...symbolsInFiles].map((v) => ({ kind: "symbol", value: v, word: true })),
    ...[...messagesInFiles].map((v) => ({ kind: "message", value: v, word: false })),
  ];
  // Interfaces named in the diff come first, so whole-file results cannot push them past the caps.
  const direct = {
    route: new Set(extracted.routes),
    symbol: new Set(extracted.symbols),
    message: new Set(extracted.messages),
  };
  const targets = [
    ...allTargets.filter((t) => direct[t.kind].has(t.value)),
    ...allTargets.filter((t) => !direct[t.kind].has(t.value)),
  ].slice(0, maxTargets);

  const matches = [];
  for (const t of targets) {
    const rawLines = searchRepo(root, t.value, { word: t.word });
    const hits = [];
    for (const rl of rawLines) {
      const h = parseGrepHit(rl);
      if (!h) continue;
      if (changedSet.has(h.file)) continue;
      hits.push(h);
      if (hits.length >= maxHitsPerTarget) break;
    }
    if (hits.length > 0) {
      matches.push({ kind: t.kind, value: t.value, hits });
    }
  }

  if (matches.length === 0) {
    return { targets, matches, text: "" };
  }

  const lines = ["Call-site context (unchanged callers in repo for changed symbols/routes/messages):"];
  for (const m of matches) {
    lines.push("- " + m.kind + " " + JSON.stringify(m.value) + ":");
    for (const h of m.hits) {
      lines.push("  - " + h.file + ":" + h.line + ": " + h.snippet);
    }
  }
  let text = lines.join("\n");
  if (text.length > maxChars) {
    text = text.slice(0, maxChars) + "\n...[call-site context truncated]...";
  }
  return { targets, matches, text };
}
