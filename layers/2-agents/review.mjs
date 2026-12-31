import fs from "node:fs";
import path from "node:path";

/**
 * Build a blind diff review prompt.
 * Sees ONLY the ticket contract and the unified git diff -- never worker logs or reasoning.
 */
export const REVIEW_PASS_PRESETS = {
  handoff: ["bugs-privacy", "structure", "comments", "adversary"],
  "4-pass": ["bugs-privacy", "structure", "comments", "adversary"],
};

export const REVIEW_PASS_LENSES = {
  default: "Block ONLY on reproducible bugs, weakened/skipped tests, security holes, or violated constraints.",
  "bugs-privacy": "Focus on reproducible bugs, privacy leaks, PII or secret exposure, consent/data-handling violations, and weakened or skipped tests.",
  structure: "Focus on code structure, modularity, domain boundaries, dead code, and unnecessary complexity or abstractions.",
  comments: "Focus on misleading, stale, redundant, or missing invariant comments.",
  adversary: "Act as an adversary trying to break this change. Use the real verification run output below and report ONLY reproducible failures or regressions proved by the run or diff.",
};

export function parseReviewPasses(raw) {
  if (!raw) return ["default"];
  const list = Array.isArray(raw) ? raw : String(raw).split(",");
  const out = [];
  for (const entry of list) {
    const token = String(entry || "").trim().toLowerCase();
    if (!token) continue;
    if (REVIEW_PASS_PRESETS[token]) {
      for (const p of REVIEW_PASS_PRESETS[token]) if (!out.includes(p)) out.push(p);
    } else if (REVIEW_PASS_LENSES[token]) {
      if (!out.includes(token)) out.push(token);
    } else {
      throw new Error("Unknown review pass: " + token + " (expected: " + Object.keys(REVIEW_PASS_LENSES).join(", ") + ", or preset: handoff)");
    }
  }
  return out.length > 0 ? out : ["default"];
}

export function buildReviewPassPrompt(passName, ticket, diffText, extra = {}) {
  const lens = REVIEW_PASS_LENSES[passName] || REVIEW_PASS_LENSES.default;
  const maxDiffChars = 24000;
  const clipped = String(diffText || "").slice(0, maxDiffChars);
  const truncNote = String(diffText || "").length > maxDiffChars ? "\n...[diff truncated]..." : "";
  const parts = [
    "You are a blind code reviewer (pass: " + passName + "). You did NOT write this code and you have NO worker logs.",
    "Review ONLY the ticket contract and the unified diff below.",
    lens,
    "Updating an existing test to match a behavior change required by the ticket outcome is valid when assertions remain strict; block only if assertions are weakened, skipped, or contradict the outcome.",
    "Reply with EXACTLY one of:",
    "1) PASS  (on line 1, nothing else)",
    "2) FAIL  (on line 1, followed by at most 5 concise bullet points naming file and reproducible finding)",
    "",
    "Ticket ID: " + ticket.id,
    "Outcome: " + ticket.outcome,
    "Constraints: " + (ticket.constraints || []).join("; "),
    "",
    "Unified Diff:",
    clipped + truncNote,
  ];
  if (passName === "adversary" && extra.verifyOutput) {
    parts.push("", "Verification run output (exit " + (extra.verifyCode ?? 0) + "):", String(extra.verifyOutput).slice(0, 8000));
  }
  return parts.join("\n");
}
export function buildBlindReviewPrompt(ticket, diffText) {
  const maxDiffChars = 24000;
  const clipped = String(diffText || "").slice(0, maxDiffChars);
  const truncNote = String(diffText || "").length > maxDiffChars ? "\n...[diff truncated]..." : "";
  return [
    "You are a blind code reviewer. You did NOT write this code and you have NO worker logs.",
    "Review ONLY the ticket contract and the unified diff below.",
    "Block ONLY on reproducible bugs, weakened/skipped tests, security holes, or violated constraints.",
    "Updating an existing test to match a behavior change required by the ticket outcome is valid when assertions remain strict; block only if assertions are weakened, skipped, or contradict the outcome.",
    "Reply with EXACTLY one of:",
    "1) PASS  (on line 1, nothing else)",
    "2) FAIL  (on line 1, followed by at most 5 concise bullet points naming file and reproducible bug)",
    "",
    "Ticket ID: " + ticket.id,
    "Outcome: " + ticket.outcome,
    "Constraints: " + (ticket.constraints || []).join("; "),
    "",
    "Unified Diff:",
    clipped + truncNote,
  ].join("\n");
}

/**
 * Strict fail-closed verdict parser: exact PASS or FAIL on the first non-empty line.
 */
export function parseReviewVerdict(rawText) {
  const lines = String(rawText || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("```"));
  if (lines.length === 0) {
    return { verdict: "FAIL", findings: ["empty reviewer output (fail-closed)"] };
  }
  const first = lines[0];
  if (first === "PASS") {
    return { verdict: "PASS", findings: [] };
  }
  if (first === "FAIL" || first.startsWith("FAIL:") || first.startsWith("FAIL ")) {
    const rest = lines.slice(1).slice(0, 5);
    if (first.length > 4) rest.unshift(first.slice(4).replace(/^[:\s-]+/, ""));
    return {
      verdict: "FAIL",
      findings: rest.length > 0 ? rest.slice(0, 5) : ["reviewer returned FAIL without details"],
    };
  }
  return {
    verdict: "FAIL",
    findings: ["ambiguous reviewer output (expected exact PASS or FAIL): " + first.slice(0, 120)],
  };
}

/**
 * Run a blind diff review either from a fixture file (offline proof) or a fresh read-only agent container.
 */
export async function runBlindReview({
  ticket,
  diffText,
  workerCopy,
  ticketOutDir,
  round = 1,
  cli = "claude",
  model = "claude-sonnet-5-5",
  reviewFile = null,
  runPodmanAsync = null,
  safeContainerName = null,
  redactSecrets = (s) => s,
}) {
  let raw = "";
  if (reviewFile) {
    raw = fs.readFileSync(path.resolve(reviewFile), "utf8");
  } else {
    if (!runPodmanAsync || !safeContainerName) {
      throw new Error("runBlindReview requires runPodmanAsync when reviewFile is not provided");
    }
    const prompt = buildBlindReviewPrompt(ticket, diffText);
    const home = process.env.HOME || "/home/kos";
    const envFlags = [];
    for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"]) {
      if (process.env[k]) envFlags.push("-e", k + "=" + process.env[k]);
    }
    const cmd = cli === "codex"
      ? ["codex", "exec", "--sandbox", "read-only", "-m", model, prompt]
      : ["claude", "-p", "--model", model, "--permission-mode", "plan", prompt];
    const r = await runPodmanAsync([
      "run", "--rm", "--name", safeContainerName("sf-review-r" + round, ticket.id),
      "--network", "sf",
      "--userns", "keep-id", "--user", "1000:1000",
      ...envFlags,
      "-v", workerCopy + ":/work:ro,Z",
      ...(fs.existsSync(path.join(home, ".claude")) ? ["-v", path.join(home, ".claude") + ":/home/kos/.claude:ro,Z"] : []),
      ...(fs.existsSync(path.join(home, ".codex")) ? ["-v", path.join(home, ".codex") + ":/home/kos/.codex:ro,Z"] : []),
      "-w", "/work",
      "localhost/sf-agent:local",
      ...cmd,
    ], { timeout: 180000 });
    raw = redactSecrets((r.stdout || "") + (r.code !== 0 ? "\n" + (r.stderr || "") : ""));
  }
  const parsed = parseReviewVerdict(raw);
  fs.writeFileSync(path.join(ticketOutDir, "review-round-" + round + ".txt"), redactSecrets(raw));
  return { ok: parsed.verdict === "PASS", ...parsed, raw: redactSecrets(raw) };
}
