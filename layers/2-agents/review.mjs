import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_POLICY_PATH = path.join(MODULE_DIR, "review-policy.json");

export const COMMENT_CATEGORIES = ["false", "stale", "missing-invariant", "redundant", "style"];
export const BUG_CATEGORIES = ["correctness", "privacy", "security", "contract-break", "test-weakened"];
export const SCOPE_CATEGORY = "scope-escalation";
export const REVIEW_CATEGORIES = [...BUG_CATEGORIES, ...COMMENT_CATEGORIES, SCOPE_CATEGORY];
export const REVIEW_SEVERITIES = ["info", "low", "medium", "high", "critical"];

const CATEGORY_SET = new Set(REVIEW_CATEGORIES);
const SEVERITY_RANK = Object.fromEntries(REVIEW_SEVERITIES.map((s, i) => [s, i]));

export const REVIEW_PASS_PRESETS = {
  handoff: ["bugs-privacy", "structure", "comments", "adversary"],
  "4-pass": ["bugs-privacy", "structure", "comments", "adversary"],
};

export const REVIEW_PASS_LENSES = {
  default: "Report reproducible bugs, weakened/skipped tests, security/privacy holes, contract breaks, false/stale comments, or scope escalations.",
  "bugs-privacy": "Focus on reproducible bugs, privacy leaks, PII or secret exposure, consent/data-handling violations, contract breaks, and weakened or skipped tests.",
  structure: "Focus on code structure, modularity, domain boundaries, dead code, contract breaks, and unnecessary complexity or abstractions.",
  comments: "Focus on comments made false or stale by the diff, missing invariant comments, redundant comments, and comment style.",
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

export function validateReviewPolicy(policy, source = "review-policy") {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new Error("Invalid review policy (" + source + "): expected JSON object");
  }
  const blockCategories = policy.blockCategories;
  if (!blockCategories || typeof blockCategories !== "object" || Array.isArray(blockCategories)) {
    throw new Error("Invalid review policy (" + source + "): missing blockCategories object");
  }
  const normalized = {};
  for (const [cat, threshold] of Object.entries(blockCategories)) {
    if (!CATEGORY_SET.has(cat) || cat === SCOPE_CATEGORY) {
      throw new Error("Invalid review policy (" + source + "): unknown category " + JSON.stringify(cat));
    }
    if (threshold !== "never" && !(threshold in SEVERITY_RANK)) {
      throw new Error("Invalid review policy (" + source + "): invalid threshold " + JSON.stringify(threshold) + " for " + cat);
    }
    normalized[cat] = threshold;
  }
  const scopeEscalation = policy.scopeEscalation || "escalate";
  if (scopeEscalation !== "escalate" && scopeEscalation !== "fail") {
    throw new Error("Invalid review policy (" + source + "): invalid scopeEscalation " + JSON.stringify(scopeEscalation));
  }
  return { blockCategories: normalized, scopeEscalation };
}

function mergePolicy(base, override, source) {
  if (!override || typeof override !== "object" || Array.isArray(override)) {
    throw new Error("Invalid review policy (" + source + "): expected JSON object");
  }
  return validateReviewPolicy({
    blockCategories: { ...base.blockCategories, ...(override.blockCategories || {}) },
    scopeEscalation: override.scopeEscalation ?? base.scopeEscalation,
  }, source);
}

export function loadReviewPolicy({ repoRoot = null, policyPath = null } = {}) {
  let policy = validateReviewPolicy(
    JSON.parse(fs.readFileSync(DEFAULT_POLICY_PATH, "utf8")),
    DEFAULT_POLICY_PATH,
  );
  if (repoRoot) {
    const repoOverride = path.join(path.resolve(repoRoot), ".sf-review.json");
    if (fs.existsSync(repoOverride)) {
      policy = mergePolicy(policy, JSON.parse(fs.readFileSync(repoOverride, "utf8")), repoOverride);
    }
  }
  const explicitPath = policyPath || process.env.SF_REVIEW_POLICY || null;
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (!fs.existsSync(resolved)) {
      throw new Error("Review policy file not found: " + resolved);
    }
    policy = mergePolicy(policy, JSON.parse(fs.readFileSync(resolved, "utf8")), resolved);
  }
  return policy;
}

export const DEFAULT_REVIEW_POLICY = loadReviewPolicy();

/**
 * Build a blind diff review prompt.
 * Sees ONLY the ticket contract, unified git diff, and optional deterministic context -- never worker logs.
 */
export function buildReviewPassPrompt(passName, ticket, diffText, extra = {}) {
  const lens = REVIEW_PASS_LENSES[passName] || REVIEW_PASS_LENSES.default;
  const maxDiffChars = 24000;
  const clipped = String(diffText || "").slice(0, maxDiffChars);
  const truncNote = String(diffText || "").length > maxDiffChars ? "\n...[diff truncated]..." : "";
  const allowedFiles = Array.isArray(ticket.files) && ticket.files.length > 0
    ? "Allowed files: " + ticket.files.join(", ")
    : null;
  const parts = [
    "You are a blind code reviewer (pass: " + passName + "). You did NOT write this code and you have NO worker logs.",
    "Review ONLY the ticket contract, unified diff, and any deterministic context below.",
    lens,
    "Updating an existing test to match a behavior change required by the ticket outcome is valid when assertions remain strict; report test-weakened only if assertions are weakened, skipped, or contradict the outcome.",
    "Reply with ONLY a valid JSON object (no surrounding prose) of shape:",
    '{"findings":[{"category":"<category>","severity":"<severity>","file":"<path>","line":<number-or-null>,"hunk":"<optional-hunk>","message":"<concise reproducible finding>"}]}',
    'If there are no findings, reply with: {"findings":[]}',
    "Allowed categories:",
    "- Bugs: " + BUG_CATEGORIES.join(", "),
    "- Comments: " + COMMENT_CATEGORIES.join(", "),
    "- Scope: " + SCOPE_CATEGORY + " (use when a required fix/caller update is outside the ticket's allowed files or scope)",
    "Allowed severities: " + REVIEW_SEVERITIES.join(", "),
    "",
    "Ticket ID: " + ticket.id,
    "Outcome: " + ticket.outcome,
    "Constraints: " + (ticket.constraints || []).join("; "),
  ];
  if (allowedFiles) parts.push(allowedFiles);
  parts.push("", "Unified Diff:", clipped + truncNote);
  if (extra.callSites) {
    parts.push("", String(extra.callSites));
  }
  if (passName === "adversary" && extra.verifyOutput) {
    parts.push("", "Verification run output (exit " + (extra.verifyCode ?? 0) + "):", String(extra.verifyOutput).slice(0, 8000));
  }
  return parts.join("\n");
}

export function buildBlindReviewPrompt(ticket, diffText, extra = {}) {
  return buildReviewPassPrompt("default", ticket, diffText, extra);
}

function stripOuterJsonFence(text) {
  const trimmed = String(text || "").trim();
  const match = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

/**
 * Strict fail-closed boundary parser for structured JSON review output.
 */
export function parseReviewOutput(rawText) {
  const body = stripOuterJsonFence(String(rawText || "").replace(/\r\n/g, "\n"));
  if (!body) {
    return { ok: false, error: "empty reviewer output (fail-closed)", findings: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    const firstLine = body.split("\n")[0].slice(0, 120);
    return { ok: false, error: "ambiguous reviewer output (expected JSON {findings:[...]}): " + firstLine, findings: [] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.findings)) {
    return { ok: false, error: "ambiguous reviewer output (missing findings array)", findings: [] };
  }
  const findings = [];
  for (let i = 0; i < parsed.findings.length; i++) {
    const raw = parsed.findings[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, error: "ambiguous reviewer output (finding[" + i + "] is not an object)", findings: [] };
    }
    const category = String(raw.category || "").trim().toLowerCase();
    const severity = String(raw.severity || "").trim().toLowerCase();
    const file = typeof raw.file === "string" ? raw.file.trim() : "";
    const message = typeof raw.message === "string" ? raw.message.trim() : "";
    if (!CATEGORY_SET.has(category)) {
      return { ok: false, error: "ambiguous reviewer output (unknown category " + JSON.stringify(raw.category) + ")", findings: [] };
    }
    if (!(severity in SEVERITY_RANK)) {
      return { ok: false, error: "ambiguous reviewer output (unknown severity " + JSON.stringify(raw.severity) + ")", findings: [] };
    }
    if (!file) {
      return { ok: false, error: "ambiguous reviewer output (finding[" + i + "] missing file)", findings: [] };
    }
    if (!message) {
      return { ok: false, error: "ambiguous reviewer output (finding[" + i + "] missing message)", findings: [] };
    }
    const normalized = { category, severity, file, message };
    if (raw.line !== undefined && raw.line !== null && raw.line !== "") {
      normalized.line = raw.line;
    }
    if (typeof raw.hunk === "string" && raw.hunk.trim()) {
      normalized.hunk = raw.hunk.trim();
    }
    findings.push(normalized);
  }
  return { ok: true, error: null, findings };
}

export function formatFinding(f) {
  const loc = f.line !== undefined ? ":" + f.line : (f.hunk ? " (" + f.hunk + ")" : "");
  const where = f.file ? f.file + loc + ": " : "";
  return "[" + f.category + "/" + f.severity + "] " + where + f.message;
}

/**
 * Pure deterministic threshold evaluator.
 * Blocking findings -> FAIL; scope-escalation findings -> SCOPE_ESCALATION (or FAIL if policy says so);
 * non-blocking findings are kept as advisories, never dropped.
 */
export function evaluateReviewFindings(parsed, policy = DEFAULT_REVIEW_POLICY) {
  if (!parsed || !parsed.ok) {
    const errMsg = (parsed && parsed.error) || "invalid reviewer output (fail-closed)";
    const synth = { category: "invalid-output", severity: "critical", file: "", message: errMsg };
    return {
      verdict: "FAIL",
      ok: false,
      findings: [errMsg],
      structuredFindings: [],
      blocking: [synth],
      advisories: [],
      escalations: [],
    };
  }
  const blocking = [];
  const advisories = [];
  const escalations = [];
  for (const f of parsed.findings) {
    if (f.category === SCOPE_CATEGORY) {
      escalations.push(f);
      continue;
    }
    const threshold = policy.blockCategories[f.category] ?? "low";
    if (threshold !== "never" && SEVERITY_RANK[f.severity] >= SEVERITY_RANK[threshold]) {
      blocking.push(f);
    } else {
      advisories.push(f);
    }
  }
  const verdict = resolveVerdict(blocking.length, escalations.length, policy);
  const summaryLines = (blocking.length > 0 ? blocking : escalations).map(formatFinding);
  return {
    verdict,
    ok: verdict === "PASS",
    findings: summaryLines,
    structuredFindings: parsed.findings,
    blocking,
    advisories,
    escalations,
  };
}

export function resolveVerdict(blockingCount, escalationCount, policy = DEFAULT_REVIEW_POLICY) {
  if (blockingCount > 0) return "FAIL";
  if (escalationCount > 0) return policy.scopeEscalation === "fail" ? "FAIL" : "SCOPE_ESCALATION";
  return "PASS";
}

export function summarizeReviewPasses(passResults, policy = DEFAULT_REVIEW_POLICY) {
  const blocking = [];
  const advisories = [];
  const escalations = [];
  for (const pr of passResults) {
    for (const f of pr.blocking || []) blocking.push({ pass: pr.pass, ...f });
    for (const f of pr.advisories || []) advisories.push({ pass: pr.pass, ...f });
    for (const f of pr.escalations || []) escalations.push({ pass: pr.pass, ...f });
  }
  const verdict = resolveVerdict(blocking.length, escalations.length, policy);
  return { verdict, policy, passes: passResults, blocking, advisories, escalations };
}
export function parseReviewVerdict(rawText, policy = DEFAULT_REVIEW_POLICY) {
  return evaluateReviewFindings(parseReviewOutput(rawText), policy);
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
  policy = DEFAULT_REVIEW_POLICY,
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
      ? ["codex", "exec", "--model", model, "--sandbox", "read-only", prompt]
      : ["claude", "-p", "--model", model, "--permission-mode", "plan", prompt];
    const r = await runPodmanAsync([
      "run", "--rm", "--name", safeContainerName(ticket.id + "-review-r" + round),
      "--cap-drop=ALL", "--security-opt", "no-new-privileges",
      "--pids-limit", "256", "--memory", "2g", "--cpus", "2",
      ...envFlags,
      "-v", workerCopy + ":/work:ro,Z",
      "-v", path.join(home, ".claude") + ":/root/.claude:Z",
      "-v", path.join(home, ".codex") + ":/root/.codex:Z",
      "-w", "/work",
      "localhost/sf-agent:local",
      ...cmd,
    ], 180000);
    raw = (r.stdout || "") + (r.code !== 0 ? "\n" + (r.stderr || "") : "");
  }
  const cleanRaw = redactSecrets(raw);
  fs.mkdirSync(ticketOutDir, { recursive: true });
  fs.writeFileSync(path.join(ticketOutDir, "review-round-" + round + ".txt"), cleanRaw);
  const parsed = parseReviewVerdict(cleanRaw, policy);
  return { ...parsed, raw: cleanRaw };
}
