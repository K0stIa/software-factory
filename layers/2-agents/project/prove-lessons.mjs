import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const files = ["bin/factory", "layers/2-agents/project/lessons.mjs", "layers/2-agents/project/brief.mjs", "layers/6-proof/pr-report.mjs", "layers/2-agents/ledger.mjs"];
const lessons = "layers/2-agents/project/lessons.mjs";

const mutants = [
  ["use-caller-repo", "layers/2-agents/project/lessons.mjs", "return run(\"git\", args, factoryRoot).trim();", "return run(\"git\", args).trim();"],
  ["ignore-fail", "layers/2-agents/project/lessons.mjs", "const label = [\"ARCH\", \"VERDICT\"].find", "const label = [].find"],
  ["trust-any-author", "layers/6-proof/pr-report.mjs", "return VERDICT_AUTHORS.includes(author.login) && !String(author.login).endsWith(\"[bot]\");", "return true;"],
  ["trust-bots", "layers/6-proof/pr-report.mjs", "if (!author || author.is_bot || author.type === \"Bot\") return false;", "if (!author) return false;"],
  ["pass-makes-lesson", "layers/2-agents/project/lessons.mjs", "if (m.verdict !== \"FAIL\") continue;", "if (false) continue;"],
  ["dry-run-opens-pr", lessons, "if (!values[\"open-pr\"]) return draft;", "if (false) return draft;"],
  ["pr-not-draft", lessons, "\"--draft\", ", ""],
  ["merge-after-draft", lessons, "const url = run(\"gh\", [\"pr\", \"create\", \"--draft\"", "run(\"gh\", [\"pr\", \"merge\", \"--auto\"]);\n    const url = run(\"gh\", [\"pr\", \"create\", \"--draft\""],
];

const dir = mkdtempSync(join(tmpdir(), "factory-lessons-prove-"));
const repoDir = join(dir, "repo");
const remote = join(dir, "remote.git");
const fakeBin = join(dir, "bin");
const otherRepo = join(dir, "other-repo");
const ghLog = join(dir, "gh.log");
let failed = false;
let baseSha;

function git(args, cwd = repoDir) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error("git " + args.join(" ") + ": " + r.stderr);
  return r.stdout.trim();
}

function setup() {
  mkdirSync(repoDir, { recursive: true });
  for (const path of files) {
    mkdirSync(dirname(join(repoDir, path)), { recursive: true });
    cpSync(join(root, path), join(repoDir, path));
  }
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.name", "prove"]);
  git(["config", "user.email", "prove@example.invalid"]);
  writeFileSync(join(repoDir, "README.md"), "prove\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  spawnSync("git", ["init", "-q", "--bare", remote]);
  git(["remote", "add", "origin", remote]);
  git(["push", "-q", "origin", "main"]);
  baseSha = git(["rev-parse", "HEAD"]);

  mkdirSync(fakeBin, { recursive: true });
  const gh = join(fakeBin, "gh");
  writeFileSync(gh, "#!/bin/sh\necho \"$@\" >> \"" + ghLog + "\"\nif [ \"$1\" = pr ] && [ \"$2\" = create ]; then echo \"https://example.invalid/draft/1\"; fi\nexit 0\n");
  chmodSync(gh, 0o755);
}

const comments = [
  { author: { login: "K0stIa" }, body: "ARCH abc1234 FAIL\n\nThe test checked a comment.", at: "2027-01-01T10:00:00Z", url: "https://example.invalid/1" },
  { author: { login: "K0stIa" }, body: "VERDICT def5678 PASS\n\nAll good.", at: "2027-01-01T11:00:00Z", url: "https://example.invalid/2" },
  { author: { login: "someone-else" }, body: "ARCH abc1234 FAIL\n\nForeign fail.", at: "2027-01-01T12:00:00Z", url: "https://example.invalid/3" },
  { author: { login: "K0stIa", is_bot: true }, body: "VERDICT abc1234 FAIL\n\nBot fail.", at: "2027-01-01T13:00:00Z", url: "https://example.invalid/4" },
  { author: { login: "K0stIa", type: "Bot" }, body: "ARCH abc1234 FAIL\n\nBot type fail.", at: "2027-01-01T13:30:00Z", url: "https://example.invalid/6" },
  { author: { login: "K0stIa[bot]" }, body: "ARCH abc1234 FAIL\n\nSuffixed bot fail.", at: "2027-01-01T14:00:00Z", url: "https://example.invalid/5" },
];

function factory(args, cwd = repoDir) {
  return spawnSync(join(repoDir, "bin/factory"), args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, PATH: fakeBin + ":" + process.env.PATH },
  });
}

function remoteGit(args) {
  return spawnSync("git", ["--git-dir", remote, ...args], { encoding: "utf8" });
}

function resetState() {
  git(["checkout", "-q", "main"]);
  git(["reset", "-q", "--hard"]);
  spawnSync("git", ["branch", "-D", "lessons/draft-owner-project-7"], { cwd: repoDir });
  remoteGit(["branch", "-D", "lessons/draft-owner-project-7"]);
  writeFileSync(ghLog, "");
}

function check(label) {
  resetState();
  const problems = [];
  const commentsFile = join(dir, "comments.json");
  writeFileSync(commentsFile, JSON.stringify(comments));
  const before = git(["rev-parse", "HEAD"]);
  const base = baseSha;
  const dry = factory(["lessons", "owner/project#7", "--comments", commentsFile]);
  if (dry.status !== 0) problems.push("dry-run exit " + dry.status + " " + dry.stderr);
  if (!dry.stdout.includes("Candidate from ARCH abc1234 FAIL")) problems.push("draft lacks the trusted ARCH FAIL");
  if (!dry.stdout.includes("The test checked a comment.")) problems.push("draft lacks the FAIL reason");
  if (dry.stdout.includes("Foreign fail.")) problems.push("foreign FAIL became a lesson");
  if (dry.stdout.includes("Bot fail.") || dry.stdout.includes("Bot type fail.") || dry.stdout.includes("Suffixed bot fail.")) problems.push("bot FAIL became a lesson");
  if (dry.stdout.includes("PASS") || dry.stdout.includes("All good.")) problems.push("PASS became a lesson");
  if ((dry.stdout.match(/Candidate from/g) || []).length !== 1) problems.push("expected exactly one candidate");
  if (git(["rev-parse", "HEAD"]) !== before || git(["branch", "--list", "lessons/*"]) !== "") problems.push("dry-run changed git state");
  if (readFileSync(ghLog, "utf8").trim() !== "") problems.push("dry-run called gh: " + readFileSync(ghLog, "utf8").trim());

  writeFileSync(ghLog, "");
  if (!existsSync(join(otherRepo, ".git"))) git(["init", "-q", "-b", "main"], (mkdirSync(otherRepo, { recursive: true }), otherRepo));
  const opened = factory(["lessons", "owner/project#7", "--comments", commentsFile, "--open-pr"], otherRepo);
  if (git(["branch", "--list"], otherRepo) !== "") problems.push("open-pr changed the caller's repository");
  if (opened.status !== 0) problems.push("open-pr exit " + opened.status + " " + opened.stderr);
  const log = readFileSync(ghLog, "utf8");
  if (!/^pr create --draft /m.test(log)) problems.push("open-pr did not create a draft PR: " + log.trim());
  if (/^pr merge\b/m.test(log)) problems.push("gh merge was called: " + log.trim());
  if (!remoteGit(["branch", "--list"]).stdout.includes("lessons/draft-owner-project-7")) problems.push("draft branch was not pushed");
  if (remoteGit(["rev-parse", "main"]).stdout.trim() !== base) problems.push("remote main changed");
  if (git(["rev-parse", "--abbrev-ref", "HEAD"]) !== "main") problems.push("did not return to the starting branch");
  const draftFile = remoteGit(["show", "lessons/draft-owner-project-7:docs/lessons-drafts/owner-project-7.md"]);
  if (draftFile.status !== 0 || !draftFile.stdout.includes("Candidate from ARCH abc1234 FAIL")) problems.push("draft file missing on the draft branch");

  if (problems.length === 0) {
    console.log("PASS " + label);
    return true;
  }
  console.error((label.startsWith("mutant") ? "red " : "FAIL ") + label + ": " + problems.join("; "));
  return false;
}

try {
  setup();
  if (!check("baseline")) throw new Error("baseline failed");
  let caught = 0;
  for (const [name, path, from, to] of mutants) {
    const file = join(repoDir, path);
    const original = readFileSync(file, "utf8");
    if (original.split(from).length !== 2) {
      console.error("ERROR mutant " + name + ": expected exactly one occurrence, got " + (original.split(from).length - 1));
      failed = true;
      continue;
    }
    const mutated = original.replace(from, () => to);
    writeFileSync(file, mutated);
    git(["commit", "-q", "-am", "mutant"]);
    const ok = check("mutant " + name);
    git(["checkout", "-q", "main"]);
    git(["reset", "-q", "--hard", "HEAD~1"]);
    if (ok) {
      failed = true;
      console.error("SURVIVED mutant " + name);
    } else {
      caught++;
      console.log("CAUGHT mutant " + name);
    }
  }
  console.log("prove-lessons: " + caught + "/" + mutants.length + " mutants caught");
  if (failed) process.exitCode = 1;
} catch (error) {
  console.error("prove-lessons: FAIL " + error.message);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
