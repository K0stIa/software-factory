#!/usr/bin/env node
// Layer 6 adversarial break-it step: a fresh agent with zero context of the source code
// (run from /tmp, tools disabled) receives only the user-facing feature description,
// writes a Playwright scenario trying to break edge cases, and runs it through control.mjs with video.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const cli = process.env.SF_BREAK_CLI || "claude";
const model = process.env.SF_BREAK_MODEL || "claude-haiku-5-5";
const outDir = process.env.BREAK_EVIDENCE_DIR || "evidence/layer6-break";
const scenarioPath = "/tmp/sf-break-scenario.mjs";

const prompt = [
  "You are a fresh QA tester who has NOT seen the source code. Do not call any tools.",
  "Feature description: A web page with an <h1> greeting 'Hello, Factory' and a counter button showing '0 clicks' initially, '1 click' after 1 click, and '<N> clicks' for N != 1.",
  "Output a single ```js code block containing ONLY valid ES module JavaScript exporting `export default async function(page)`.",
  "Use only standard Playwright `page` methods (no external imports). Test edge cases: initial state, singular/plural transitions 0->1->2->5, rapid clicks, keyboard Enter on the focused button, and verify the <h1> stays 'Hello, Factory'. Keep it under 40 lines.",
].join("\n");

const gen = spawnSync(
  "node",
  ["layers/2-agents/run-agent.mjs", "--cli", cli, "--model", model, "--role", "break-it", "--cwd", "/tmp", "--prompt", prompt],
  { encoding: "utf8", timeout: 120000 }
);
if (gen.status !== 0) {
  console.error("FAIL break-it agent generation:", gen.stderr || gen.stdout);
  process.exit(1);
}

const raw = (gen.stdout || '').trim();
const fenced = raw.match(/```(?:js|mjs|javascript)?\s*([\s\S]*?)```/i);
let code = fenced ? fenced[1].trim() : raw;
const idx = code.indexOf("export default");
if (idx > 0) code = code.slice(idx);
if (!code.includes("export default")) {
  console.error("FAIL break-it: agent did not output an ES module default export");
  console.error(raw.slice(0, 400));
  process.exit(1);
}

fs.writeFileSync(scenarioPath, code + "\n");
console.log("GENERATED scenario (" + code.length + " bytes) via " + cli + "/" + model);

const run = spawnSync(
  "node",
  ["layers/6-proof/control.mjs", "--scenario", scenarioPath, "--out", outDir],
  { encoding: "utf8", timeout: 60000 }
);
process.stdout.write(run.stdout || '');
if (run.stderr) process.stderr.write(run.stderr);
fs.rmSync(scenarioPath, { force: true });
if (run.status !== 0) {
  console.error("break-6: FEATURE BROKEN OR SCENARIO FAILED (exit " + run.status + ")");
  process.exit(run.status || 1);
}
console.log("break-6: SURVIVED ADVERSARIAL RUN (video in " + path.join(outDir, "latest.webm") + ")");
