#!/usr/bin/env node
// Layer 7 Bombadil runner: builds app/ (or --app-dir) to a temp dir, serves it on an ephemeral port,
// and runs Bombadil property-based exploration using Playwright's Chromium (--headless --no-sandbox).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

function findChrome() {
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || "/ms-playwright";
  for (const entry of fs.readdirSync(root)) {
    if (!entry.startsWith("chromium-")) continue;
    const candidate = path.join(root, entry, "chrome-linux64", "chrome");
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("chromium binary not found under " + root);
}

function serveDir(dir) {
  const resolvedRoot = path.resolve(dir);
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
      const file = path.resolve(resolvedRoot, rel);
      if (!file.startsWith(rootPrefix) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const ext = path.extname(file);
      res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream" });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

function runAsync(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code ?? 1, stdout, stderr }));
  });
}

let timeLimit = "8s";
let specPath = "layers/7-math/bombadil/spec.ts";
let appDir = process.env.SF_APP_DIR || "app";
const positional = [];
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--app-dir" && process.argv[i + 1]) appDir = process.argv[++i];
  else positional.push(process.argv[i]);
}
if (positional[0]) timeLimit = positional[0];
if (positional[1]) specPath = positional[1];

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sf-bombadil-"));
const distDir = path.join(tmpRoot, "dist");
const outPath = path.join(tmpRoot, "trace");

let server;
try {
  execFileSync("npx", ["vite", "build", appDir, "--configLoader", "native", "--outDir", distDir, "--emptyOutDir"], {
    stdio: "pipe",
  });
  const started = await serveDir(distDir);
  server = started.server;
  const chrome = findChrome();
  const url = "http://127.0.0.1:" + started.port;
  const res = await runAsync(
    "bombadil",
    [
      "browser",
      "test",
      "--headless",
      "--no-sandbox",
      "--no-screenshots",
      "--time-limit",
      timeLimit,
      "--exit-on-violation",
      "--output-path",
      outPath,
      url,
      specPath,
    ],
    { env: { ...process.env, CHROME: chrome } },
  );
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);

  const traceOut = spawnSync("bombadil", ["trace", outPath], { encoding: "utf8" });
  const steps = (traceOut.stdout || "").split("\n").filter((l) => /^#\d+/.test(l));
  console.log("bombadil explored " + steps.length + " states");
  if (res.status === 0 && steps.length < 3) {
    console.error("FAIL: bombadil explored fewer than 3 states");
    process.exit(1);
  }
  process.exit(res.status);
} finally {
  if (server) server.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
