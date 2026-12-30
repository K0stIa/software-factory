#!/usr/bin/env node
// Layer 3 Signals watcher: wakes on file drops in inbox/ or HTTP POST /signal
// (container-only on the sf network, no host port), groups related events,
// drops noise/info, and writes a decision-only digest atomically.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const DECISION_KINDS = new Set(["decision", "alert"]);
const MAX_BODY_BYTES = 1024 * 1024;

function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2, 8));
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, filePath);
}

export function buildDigest(events) {
  const groups = new Map();
  let droppedCount = 0;
  for (const ev of events) {
    if (!DECISION_KINDS.has(ev.kind)) {
      droppedCount += 1;
      continue;
    }
    const key = ev.group || ((ev.source || "unknown") + ":" + (ev.id || "anon"));
    if (!groups.has(key)) {
      groups.set(key, {
        group: key,
        kind: ev.kind,
        sources: new Set(),
        summaries: new Set(),
        actions: new Set(),
        count: 0,
      });
    }
    const g = groups.get(key);
    g.count += 1;
    if (ev.source) g.sources.add(ev.source);
    if (ev.summary) g.summaries.add(ev.summary);
    if (ev.action) g.actions.add(ev.action);
  }
  const decisions = Array.from(groups.values()).map((g) => ({
    group: g.group,
    kind: g.kind,
    count: g.count,
    sources: Array.from(g.sources),
    summaries: Array.from(g.summaries),
    actions: Array.from(g.actions),
  }));
  return {
    generatedAt: new Date().toISOString(),
    totalEvents: events.length,
    decisionsCount: decisions.length,
    droppedCount,
    decisions,
  };
}

function renderMarkdown(digest) {
  const lines = ["# Signal Digest", "", "Decisions: " + digest.decisionsCount + " | Dropped noise: " + digest.droppedCount + " | Total: " + digest.totalEvents, ""];
  for (const d of digest.decisions) {
    lines.push("## [" + d.kind + "] " + d.group + " (" + d.count + " events)");
    for (const s of d.summaries) lines.push("- " + s);
    for (const a of d.actions) lines.push("- Action: " + a);
    lines.push("");
  }
  return lines.join("\n");
}

function processInbox(inboxDir, outDir) {
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const files = fs.readdirSync(inboxDir).filter((f) => f.endsWith(".json") && !f.startsWith(".")).sort();
  const events = [];
  for (const f of files) {
    const full = path.join(inboxDir, f);
    try {
      const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
      if (Array.isArray(parsed)) events.push(...parsed);
      else events.push(parsed);
    } catch {}
  }
  const digest = buildDigest(events);
  writeAtomic(path.join(outDir, "digest.json"), JSON.stringify(digest, null, 2) + "\n");
  writeAtomic(path.join(outDir, "digest.md"), renderMarkdown(digest));
  return digest;
}

function parseArgs(argv) {
  const opts = { inbox: "evidence/signals/inbox", out: "evidence/signals", port: 0, once: false };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--inbox") opts.inbox = argv[++i];
    else if (argv[i] === "--out") opts.out = argv[++i];
    else if (argv[i] === "--port") opts.port = Number(argv[++i]);
    else if (argv[i] === "--once") opts.once = true;
  }
  return opts;
}

if (import.meta.url === "file://" + process.argv[1]) {
  const opts = parseArgs(process.argv);
  const inboxDir = path.resolve(opts.inbox);
  const outDir = path.resolve(opts.out);
  const initial = processInbox(inboxDir, outDir);
  if (opts.once) {
    console.log("DIGEST decisions=" + initial.decisionsCount + " dropped=" + initial.droppedCount + " total=" + initial.totalEvents);
    process.exit(0);
  }
  let ignoreNextWatch = false;
  const watcher = fs.watch(inboxDir, (_ev, filename) => {
    if (filename && String(filename).startsWith(".")) return;
    if (ignoreNextWatch) {
      ignoreNextWatch = false;
      return;
    }
    processInbox(inboxDir, outDir);
  });
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "POST" && req.url === "/signal") {
      let body = "";
      let bytes = 0;
      let tooLarge = false;
      req.on("data", (c) => {
        bytes += c.length;
        if (bytes > MAX_BODY_BYTES) {
          tooLarge = true;
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "payload too large" }));
          req.destroy();
          return;
        }
        body += c;
      });
      req.on("end", () => {
        if (tooLarge) return;
        try {
          const ev = JSON.parse(body);
          const name = Date.now() + "-" + Math.random().toString(36).slice(2, 8) + ".json";
          ignoreNextWatch = true;
          writeAtomic(path.join(inboxDir, name), JSON.stringify(ev, null, 2));
          const d = processInbox(inboxDir, outDir);
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ accepted: true, decisionsCount: d.decisionsCount, droppedCount: d.droppedCount }));
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  server.listen(opts.port || 8787, "0.0.0.0", () => {
    const { port } = server.address();
    console.log("LISTENING 0.0.0.0:" + port);
  });
  const stop = () => { watcher.close(); server.close(() => process.exit(0)); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
