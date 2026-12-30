import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Count added/removed lines in a unified diff (excluding file headers +++/---).
 */
export function countDiffStats(diffText) {
  let added = 0;
  let removed = 0;
  for (const line of String(diffText || "").split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed, total: added + removed };
}

/**
 * Compute shift stop deadline in epoch ms from --stop-at HH:MM and/or --max-minutes N.
 * For --stop-at HH:MM: if target is >12h in the past (e.g. starting 22:30 with --stop-at 06:30),
 * it targets tomorrow morning; otherwise it targets today (so 06:31 with --stop-at 06:30 stops now).
 */
export function parseStopDeadline({ stopAt = null, maxMinutes = null, nowMs = Date.now() } = {}) {
  let deadline = null;
  if (stopAt != null && String(stopAt).trim() !== "") {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(stopAt).trim());
    if (!m) throw new Error("Invalid --stop-at format (expected HH:MM): " + stopAt);
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
      throw new Error("Invalid --stop-at clock value: " + stopAt);
    }
    const d = new Date(nowMs);
    d.setHours(hh, mm, 0, 0);
    let targetMs = d.getTime();
    if (nowMs - targetMs > 12 * 3600 * 1000) {
      targetMs += 24 * 3600 * 1000;
    }
    deadline = targetMs;
  }
  if (maxMinutes != null && maxMinutes !== "") {
    const mins = Number(maxMinutes);
    if (!Number.isFinite(mins)) throw new Error("Invalid --max-minutes: " + maxMinutes);
    const rel = nowMs + mins * 60 * 1000;
    deadline = deadline == null ? rel : Math.min(deadline, rel);
  }
  return deadline;
}

export function isPastDeadline(deadlineMs, nowMs = Date.now()) {
  return deadlineMs != null && nowMs >= deadlineMs;
}

/**
 * Stop-and-keep-files parking: preserve structured NOTES.md, worker.diff, worker.log
 * under <outDir>/parked/<ticketId>/ and append a 1-line decision prompt to questions.md.
 */
export function parkTicket(outDir, ticket, { reason, diffText = "", diffStats = null, failedGate = "", workerLog = "" } = {}) {
  const parkDir = path.join(outDir, "parked", ticket.id);
  fs.mkdirSync(parkDir, { recursive: true });
  const stats = diffStats || countDiffStats(diffText);
  const firstFailLine = String(failedGate || "").split("\n").map((s) => s.trim()).find(Boolean) || reason || "parked";
  const notes = [
    "# Parked: " + ticket.id,
    "- Reason: " + (reason || "gate_failed"),
    "- Diff: +" + stats.added + "/-" + stats.removed + " (" + stats.total + " lines)",
    "- Failure: " + firstFailLine.slice(0, 240),
    "- Decision needed: inspect worker.diff / worker.log, adjust ticket constraints or fix root cause, then rerun with --resume.",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(parkDir, "NOTES.md"), notes);
  if (diffText) fs.writeFileSync(path.join(parkDir, "worker.diff"), diffText);
  if (workerLog) fs.writeFileSync(path.join(parkDir, "worker.log"), workerLog);

  const qLine = "- [" + ticket.id + "] (" + (reason || "parked") + ", +" + stats.added + "/-" + stats.removed + "): " + firstFailLine.slice(0, 140) + "\n";
  fs.mkdirSync(outDir, { recursive: true });
  fs.appendFileSync(path.join(outDir, "questions.md"), qLine);
  return parkDir;
}

export function sanitizeBranchName(prefix, ticketId) {
  return (String(prefix) + String(ticketId)).replace(/[^a-zA-Z0-9._/-]/g, "-").replace(new RegExp("/+", "g"), "/");
}

function gitRun(repoRoot, args) {
  const r = spawnSync("git", ["-C", repoRoot, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + (r.stderr || r.stdout));
  return (r.stdout || "").trim();
}

export function commitOnBranch({ workerCopy, repoRoot, ticketId, branchPrefix, applyFn, commitFn }) {
  if (!fs.existsSync(path.join(repoRoot, ".git"))) {
    throw new Error("--branch-prefix requires a git repository at " + repoRoot);
  }
  const baseRef = gitRun(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = sanitizeBranchName(branchPrefix, ticketId);
  gitRun(repoRoot, ["checkout", "-B", branch]);
  try {
    applyFn(workerCopy, repoRoot);
    const sha = commitFn(repoRoot, ticketId);
    return { branch, sha, baseRef };
  } finally {
    gitRun(repoRoot, ["checkout", baseRef]);
  }
}
