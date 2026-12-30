#!/usr/bin/env node
// Layer 2 Agents orchestrator:
// - Lead runs in a container with the repo mounted READ-ONLY (:ro,Z) and only splits/checks.
// - Each worker runs in its own fresh container sf-worker-<n> on an isolated copy of the repo.
// - Enforces ledger budget cap before dispatching any work.
// - Verifies worker output with Layer 4, 5, and 6 gates before marking a ticket done.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkBudget, DEFAULT_LEDGER } from "./ledger.mjs";

const REQUIRED_FIELDS = ["id", "outcome", "constraints", "verify", "budgetUsd"];

export function validateTicket(ticket) {
  for (const f of REQUIRED_FIELDS) {
    if (ticket[f] === undefined || ticket[f] === null || ticket[f] === "") {
      throw new Error("Ticket missing required field: " + f);
    }
  }
  if (!Array.isArray(ticket.constraints) || ticket.constraints.length === 0) {
    throw new Error("Ticket constraints must be a non-empty array");
  }
  if (!Array.isArray(ticket.verify) || ticket.verify.length === 0) {
    throw new Error("Ticket verify must be a non-empty array");
  }
  if (typeof ticket.budgetUsd !== "number" || ticket.budgetUsd <= 0) {
    throw new Error("Ticket budgetUsd must be a positive number");
  }
  return ticket;
}

function runPodman(args, opts = {}) {
  const res = spawnSync("podman", args, {
    encoding: "utf8",
    timeout: opts.timeout || 240000,
    stdio: "pipe",
  });
  return {
    code: res.status ?? 1,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  };
}

function copyRepoForWorker(root) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-worker-repo-"));
  const skip = new Set([".git", "node_modules", "secrets", "evidence"]);
  for (const entry of fs.readdirSync(root)) {
    if (skip.has(entry)) continue;
    fs.cpSync(path.join(root, entry), path.join(tmp, entry), { recursive: true });
  }
  return tmp;
}

function parseArgs(argv) {
  const opts = {
    ticket: "layers/2-agents/tickets/001-counter-reset.json",
    mode: "check",
    ledger: process.env.SF_LEDGER || DEFAULT_LEDGER,
    outDir: "evidence/layer2",
    workerIndex: "1",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--ticket") opts.ticket = argv[++i];
    else if (a === "--mode") opts.mode = argv[++i];
    else if (a === "--ledger") opts.ledger = argv[++i];
    else if (a === "--out") opts.outDir = argv[++i];
    else if (a === "--worker") opts.workerIndex = argv[++i];
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv);
  const root = process.cwd();
  const ticketPath = path.resolve(root, opts.ticket);
  const ticket = validateTicket(JSON.parse(fs.readFileSync(ticketPath, "utf8")));
  const ledgerPath = path.resolve(root, opts.ledger);
  const outDir = path.resolve(root, opts.outDir);
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Refuse new work above ledger cap
  const budget = checkBudget(ledgerPath);
  if (!budget.ok) {
    console.error("LEAD REFUSED (BUDGET BLOCKED): " + budget.reason);
    process.exit(2);
  }
  console.log("LEAD BUDGET OK: $" + budget.summary.totalUsd + "/$" + budget.summary.budgetUsd + " (ticket cap $" + ticket.budgetUsd + ")");

  // 2. Lead container: mounts repo READ-ONLY (:ro,Z) and proves write attempt fails
  const leadName = "sf-lead-" + process.pid;
  const leadProbe = runPodman([
    "run", "--rm", "--name", leadName, "--network", "sf",
    "--userns", "keep-id", "--user", "1000:1000",
    "-v", root + ":/work:ro,Z",
    "-w", "/work",
    "localhost/sf-agent:local",
    "sh", "-c",
    "if touch /work/.sf-lead-write-probe 2>/dev/null; then echo FAIL_WROTE; exit 1; fi; echo PASS lead-readonly write-blocked"
  ]);
  if (leadProbe.code !== 0 || !leadProbe.stdout.includes("PASS lead-readonly")) {
    console.error("FAIL lead read-only check:", leadProbe.stdout, leadProbe.stderr);
    process.exit(1);
  }
  console.log(leadProbe.stdout.trim());

  let leadBrief = "Split: 1 worker ticket (" + ticket.id + ") -> " + ticket.outcome;
  if (opts.mode === "demo") {
    const leadPrompt = [
      "You are the Lead agent. You NEVER write code. Restate the goal in 1 sentence and output a 3-bullet worker brief for this ticket:",
      JSON.stringify({ id: ticket.id, outcome: ticket.outcome, constraints: ticket.constraints }),
    ].join("\n");
    const leadRun = runPodman([
      "run", "--rm", "--name", leadName + "-plan", "--network", "sf",
      "--userns", "keep-id", "--user", "1000:1000",
      "-v", root + ":/work:ro,Z",
      "-v", path.join(root, "secrets") + ":/sf-secrets:ro,Z",
      "-v", path.join(root, "evidence") + ":/sf-evidence:Z",
      "-w", "/work",
      "localhost/sf-agent:local",
      "node", "layers/2-agents/run-agent.mjs",
      "--cli", ticket.cli || "claude",
      "--model", ticket.model || "claude-haiku-5-5",
      "--role", "lead",
      "--ticket", ticket.id,
      "--secrets", "/sf-secrets",
      "--ledger", "/sf-evidence/ledger.jsonl",
      "--prompt", leadPrompt,
    ]);
    if (leadRun.code !== 0) {
      console.error("FAIL lead LLM split:", leadRun.stdout, leadRun.stderr);
      process.exit(1);
    }
    leadBrief = leadRun.stdout.trim();
  }
  console.log("LEAD SPLIT:\n" + leadBrief);

  // 3. Dispatch worker in its own fresh container sf-worker-<n> on a repo copy
  const workerCopy = copyRepoForWorker(root);
  const workerName = "sf-worker-" + opts.workerIndex + "-" + process.pid;
  try {
    const commonMounts = [
      "-v", workerCopy + ":/work:Z",
      "-v", path.join(root, "node_modules") + ":/work/node_modules:ro,Z",
      "-v", path.join(root, "evidence") + ":/sf-evidence:Z",
    ];

    if (opts.mode === "demo") {
      const workerPrompt = [
        "Before editing, restate the goal and smallest change in 2 lines.",
        "Ticket " + ticket.id + ": " + ticket.outcome,
        "Constraints:",
        ...ticket.constraints.map((c) => "- " + c),
        "Edit app/src/features/counter/Counter.tsx now. Keep it minimal and clean.",
      ].join("\n");
      const wRun = runPodman([
        "run", "--rm", "--name", workerName, "--network", "sf",
        "--userns", "keep-id", "--user", "1000:1000",
        ...commonMounts,
        "-v", path.join(root, "secrets") + ":/sf-secrets:ro,Z",
        "-w", "/work",
        "localhost/sf-agent:local",
        "node", "layers/2-agents/run-agent.mjs",
        "--allow-write",
        "--cli", ticket.cli || "claude",
        "--model", ticket.model || "claude-haiku-5-5",
        "--role", "worker",
        "--ticket", ticket.id,
        "--secrets", "/sf-secrets",
        "--ledger", "/sf-evidence/ledger.jsonl",
        "--prompt", workerPrompt,
      ]);
      fs.writeFileSync(path.join(outDir, "worker.log"), wRun.stdout + "\n" + wRun.stderr);
      if (wRun.code !== 0) {
        console.error("FAIL worker run exited", wRun.code);
        process.exit(1);
      }
      console.log("PASS worker " + workerName + " finished");
    } else if (opts.mode === "reject-mutant") {
      const target = path.join(workerCopy, "app/src/features/counter/Counter.tsx");
      const orig = fs.readFileSync(target, "utf8");
      const broken = orig
        .replace('import { useState } from "react";', 'import { useState, useEffect } from "react";')
        .replace("const [count, setCount] = useState(0);", "const [count, setCount] = useState(0);\n  useEffect(() => {}, [count]);");
      fs.writeFileSync(target, broken);
      console.log("MUTANT worker " + workerName + " planted forbidden useEffect");
    } else {
      console.log("PASS worker " + workerName + " ready on isolated repo copy");
    }

    const diffRes = spawnSync("diff", ["-ru", path.join(root, "app"), path.join(workerCopy, "app")], { encoding: "utf8" });
    const diffText = diffRes.stdout || "";
    fs.writeFileSync(path.join(outDir, "worker.diff"), diffText);

    // 4. Lead verifies worker result with Layer 4, 5, and 6 gates inside container
    const verifyCmds = opts.mode === "demo"
      ? ticket.verify
      : [
          "sh layers/4-codebase/check.sh",
          "sh layers/5-cleanup/check.sh",
          "node layers/6-proof/control.mjs --out /sf-evidence/layer2-check",
        ];

    const gateResults = [];
    let allPass = true;
    for (const cmd of verifyCmds) {
      const gRun = runPodman([
        "run", "--rm", "--name", workerName + "-gate", "--network", "sf",
        "--userns", "keep-id", "--user", "1000:1000",
        ...commonMounts,
        "-w", "/work",
        "localhost/sf-factory:local",
        "sh", "-c", cmd,
      ]);
      const ok = gRun.code === 0;
      gateResults.push({ cmd, ok, code: gRun.code, output: (gRun.stdout + "\n" + gRun.stderr).trim() });
      console.log("GATE [" + (ok ? "PASS" : "FAIL") + "] " + cmd);
      if (!ok) {
        allPass = false;
        console.log(gRun.stdout.slice(0, 600));
        console.log(gRun.stderr.slice(0, 600));
        break;
      }
    }

    const status = allPass ? "done" : "rejected";
    const result = {
      ticketId: ticket.id,
      mode: opts.mode,
      workerContainer: workerName,
      status,
      leadBrief,
      diffBytes: diffText.length,
      gates: gateResults.map(({ cmd, ok, code }) => ({ cmd, ok, code })),
      verifiedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(outDir, "result.json"), JSON.stringify(result, null, 2) + "\n");

    if (!allPass) {
      console.error("LEAD STATUS: REJECTED ticket " + ticket.id + " (gate failed)");
      process.exit(1);
    }
    console.log("LEAD STATUS: DONE ticket " + ticket.id + " (all gates passed)");
  } finally {
    fs.rmSync(workerCopy, { recursive: true, force: true });
  }
}

main();
