import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { trusted, verdictInLine } from "../../6-proof/pr-report.mjs";

const factoryRoot = fileURLToPath(new URL("../../..", import.meta.url));

function fail(message) {
  throw Object.assign(new Error(message), { inputError: true });
}

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 120000, cwd });
  if (r.status !== 0) fail(cmd + " " + args.join(" ") + " failed: " + ((r.stderr || r.error?.message || "").trim()));
  return r.stdout;
}

export function candidateLessons(entries) {
  const found = [];
  const sorted = [...entries].sort((a, b) => Date.parse(a.at ?? 0) - Date.parse(b.at ?? 0));
  for (const entry of sorted) {
    if (!trusted(entry)) continue;
    const lines = String(entry.body ?? "").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const label = ["ARCH", "VERDICT"].find((name) => verdictInLine(lines[i], name));
      if (!label) continue;
      const m = verdictInLine(lines[i], label);
      if (m.verdict !== "FAIL") continue;
      const reasons = [];
      const inline = lines[i].replace(/^.*?\bFAIL\b[\s:]*/, "").trim();
      if (inline) reasons.push(inline);
      for (let j = i + 1; j < lines.length && reasons.length < 3; j++) {
        if (verdictInLine(lines[j], "ARCH") || verdictInLine(lines[j], "VERDICT")) break;
        const text = lines[j].trim();
        if (text !== "") reasons.push(text);
      }
      found.push({ label, sha: m.sha, url: entry.url ?? "", reasons });
    }
  }
  return found;
}

export function renderDraft(source, lessons) {
  const out = [
    "# Candidate lessons from " + source,
    "",
    "Draft only. A human or ARCH decides which candidates become lessons in docs/LESSONS.md.",
    "Nothing here is merged automatically.",
    "",
  ];
  if (lessons.length === 0) out.push("No ARCH or VERDICT FAIL from a trusted author. No candidate lessons.", "");
  lessons.forEach((lesson, index) => {
    out.push((index + 1) + ". Candidate from " + lesson.label + " " + lesson.sha + " FAIL" + (lesson.url ? " (" + lesson.url + ")" : ""));
    out.push("   - Problem: " + (lesson.reasons.length ? lesson.reasons.join(" ") : lesson.label + " " + lesson.sha + " FAIL"));
    out.push("   - Rule: not decided yet");
    out.push("   - How it is checked: not checked yet");
    out.push("");
  });
  return out.join("\n");
}

function parseTarget(args) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        repo: { type: "string" },
        comments: { type: "string" },
        out: { type: "string" },
        "open-pr": { type: "boolean" },
      },
    });
  } catch (error) {
    fail(error.message);
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1) fail("expected exactly one run: <owner/name>#<pr> or a PR number with --repo");
  let repo = values.repo;
  let number = positionals[0];
  const combined = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([0-9]+)$/.exec(number);
  if (combined) {
    if (repo && repo !== combined[1]) fail("--repo disagrees with " + number);
    repo = combined[1];
    number = combined[2];
  }
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) fail("missing or invalid repository: use <owner/name>#<pr> or --repo <owner/name>");
  if (!/^[0-9]+$/.test(number)) fail("invalid PR number: " + number);
  return { repo, number, values };
}

function loadEntries(repo, number, commentsFile) {
  if (commentsFile) {
    let data;
    try {
      data = JSON.parse(readFileSync(commentsFile, "utf8"));
    } catch (error) {
      fail("cannot read comments file " + commentsFile + ": " + error.message);
    }
    if (!Array.isArray(data)) fail("comments file must be a JSON array");
    return data;
  }
  const view = JSON.parse(run("gh", ["pr", "view", number, "-R", repo, "--json", "comments,reviews"]));
  return [
    ...(view.comments ?? []).map((c) => ({ author: c.author, body: c.body, at: c.createdAt, url: c.url })),
    ...(view.reviews ?? []).map((r) => ({ author: r.author, body: r.body, at: r.submittedAt, url: r.url })),
  ];
}

function git(args) {
  return run("git", args, factoryRoot).trim();
}

// Creates a branch with the draft file, pushes it, and opens a DRAFT pull request. Never merges.
function openDraftPr(repo, number, draft) {
  if (git(["status", "--porcelain"]) !== "") fail("working tree is not clean; not creating a draft branch");
  const branch = "lessons/draft-" + repo.replace("/", "-") + "-" + number;
  const path = "docs/lessons-drafts/" + repo.replace("/", "-") + "-" + number + ".md";
  const start = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  git(["fetch", "-q", "origin", "main"]);
  git(["switch", "-q", "-c", branch, "origin/main"]);
  try {
    mkdirSync(dirname(join(factoryRoot, path)), { recursive: true });
    writeFileSync(join(factoryRoot, path), draft);
    git(["add", path]);
    git(["commit", "-q", "-m", "docs: draft candidate lessons from " + repo + "#" + number]);
    git(["push", "-q", "-u", "origin", branch]);
    const url = run("gh", ["pr", "create", "--draft", "--base", "main", "--head", branch, "--title", "Draft lessons from " + repo + "#" + number, "--body", "Candidate lessons gathered from ARCH/VERDICT FAIL comments. Draft only; a human or ARCH decides. Do not merge without Kostia's word."], factoryRoot).trim();
    return { branch, path, url };
  } finally {
    if (start && start !== "HEAD") git(["switch", "-q", start]);
  }
}

export function lessons(args) {
  const { repo, number, values } = parseTarget(args);
  const source = repo + "#" + number;
  const candidates = candidateLessons(loadEntries(repo, number, values.comments));
  const draft = renderDraft(source, candidates);
  if (values["open-pr"] && candidates.length === 0) fail("no candidate lessons; draft PR not created");
  if (values.out) writeFileSync(values.out, draft);
  if (!values["open-pr"]) return draft;
  const created = openDraftPr(repo, number, draft);
  return draft + "draft PR: " + created.url + "\nbranch: " + created.branch + "\nfile: " + created.path + "\n";
}
