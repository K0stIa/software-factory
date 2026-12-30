#!/usr/bin/env node
// Layer 6 control script: builds app/, serves the built bundle via node:http
// on a free loopback port, drives it like a real user in headless Chromium,
// records a .webm video, and asserts visible behavior + non-empty video.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { chromium } from "playwright";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

function parseArgs(argv) {
  const opts = { outDir: "evidence/layer6", scenario: null, cwd: process.cwd(), appDir: process.env.SF_APP_DIR || "app" };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--out" && argv[i + 1]) opts.outDir = argv[++i];
    else if (argv[i] === "--scenario" && argv[i + 1]) opts.scenario = argv[++i];
    else if (argv[i] === "--cwd" && argv[i + 1]) opts.cwd = argv[++i];
    else if (argv[i] === "--app-dir" && argv[i + 1]) opts.appDir = argv[++i];
  }
  return opts;
}

function startStaticServer(distDir) {
  const resolvedRoot = path.resolve(distDir);
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || "/").split("?")[0];
      const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
      const filePath = path.resolve(resolvedRoot, rel);
      if (!filePath.startsWith(rootPrefix) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, url: "http://127.0.0.1:" + port + "/" });
    });
    server.on("error", reject);
  });
}

async function defaultJourney(page) {
  const h1 = await page.locator("h1").textContent();
  if (h1?.trim() !== "Hello, Factory") {
    throw new Error('Expected h1 "Hello, Factory", got ' + JSON.stringify(h1));
  }
  const counterBtn = page.getByRole("button", { name: /click/i });
  const initial = (await counterBtn.textContent())?.trim();
  if (initial !== "0 clicks") {
    throw new Error('Expected initial counter "0 clicks", got ' + JSON.stringify(initial));
  }
  await counterBtn.click();
  const after1 = (await counterBtn.textContent())?.trim();
  if (after1 !== "1 click") {
    throw new Error('Expected counter after 1 click "1 click", got ' + JSON.stringify(after1));
  }
  await counterBtn.click();
  const after2 = (await counterBtn.textContent())?.trim();
  if (after2 !== "2 clicks") {
    throw new Error('Expected counter after 2 clicks "2 clicks", got ' + JSON.stringify(after2));
  }
}

async function main() {
  const opts = parseArgs(process.argv);
  const root = path.resolve(opts.cwd);
  const outDir = path.resolve(root, opts.outDir);
  const distDir = fs.mkdtempSync("/tmp/sf-proof-dist-");
  fs.mkdirSync(outDir, { recursive: true });
  execFileSync("npx", ["vite", "build", opts.appDir, "--configLoader", "native", "--outDir", distDir, "--emptyOutDir"], {
    cwd: root, stdio: "pipe",
  });
  const { server, url } = await startStaticServer(distDir);
  let browser;
  let videoPath = null;
  const consoleErrors = [];
  const pageErrors = [];
  try {
    browser = await chromium.launch({ headless: true, slowMo: 400 });
    const context = await browser.newContext({
      viewport: { width: 800, height: 600 },
      recordVideo: { dir: outDir, size: { width: 800, height: 600 } },
    });
    const page = await context.newPage();
    page.on("console", (msg) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    await page.goto(url, { waitUntil: "networkidle" });
    if (opts.scenario) {
      const mod = await import(path.resolve(root, opts.scenario));
      if (typeof mod.default !== "function") throw new Error("Scenario must export default async function(page)");
      await mod.default(page);
    } else {
      await defaultJourney(page);
    }
    if (pageErrors.length > 0) throw new Error("Uncaught page errors: " + pageErrors.join("; "));
    if (consoleErrors.length > 0) throw new Error("Console errors: " + consoleErrors.join("; "));
    await page.waitForTimeout(1000);
    const vid = page.video();
    await context.close();
    if (vid) {
      const rawPath = await vid.path();
      videoPath = path.join(outDir, "latest.webm");
      fs.renameSync(rawPath, videoPath);
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
    fs.rmSync(distDir, { recursive: true, force: true });
  }
  if (!videoPath || !fs.existsSync(videoPath)) throw new Error("No .webm video produced");
  const stat = fs.statSync(videoPath);
  if (stat.size < 1024) throw new Error("Video too small (" + stat.size + " bytes)");
  console.log("PASS user-journey (" + url + ")");
  console.log("PASS video " + path.relative(root, videoPath) + " (" + stat.size + " bytes)");
}

main().catch((err) => { console.error("FAIL proof: " + err.message); process.exit(1); });
