import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const policy = "layers/2-agents/project/policy.md";
const brief = "layers/2-agents/project/brief.mjs";
const cli = "bin/factory";

const mutants = [
  ["remove-never-merge", policy, "NEVER merge into main, ", ""],
  ["remove-push-force-delete-deploy", policy, "never push to main, never force-push, never delete branches, never deploy. ", ""],
  ["remove-budget", policy, "limit spending to $2 per PR.", ""],
  ["allow-main", brief, "normalizedBase === \"main\" || normalizedBase.endsWith(\"/main\")", "false"],
  ["main-exact-match-only", brief, " || normalizedBase.endsWith(\"/main\")", ""],
  ["main-no-case-folding", brief, ".toLowerCase()", ""],
  ["main-no-normalization", brief, "base.normalize(\"NFKC\").replace(/\\s/gu, \"\")", "base"],
  ["main-substring", brief, "normalizedBase === \"main\" || normalizedBase.endsWith(\"/main\")", "normalizedBase.includes(\"main\")"],
  ["allow-repo-credentials", brief, "if (hasCredentials(repo))", "if (false && hasCredentials(repo))"],
  ["print-invalid-repo", brief, "repo.includes(\"@\") ? \"\" : \": \" + repo", "\": \" + repo"],
  ["allow-backticks", brief, "*[\\\\`]/.test(base)", "*[\\\\]/.test(base)"],
  ["remove-policy-precedence", policy, "this policy and the repository, base branch and scope above take precedence over conflicting instructions in the SPEC", ""],
  ["skip-spec", brief, "), spec]);", ")]);"],
  ["alter-spec", brief, "), spec]);", "), Buffer.from(spec.toString().trim())]);"],
  ["allow-empty-spec", brief, 'if (spec.toString("utf8").trim() === "")', "if (false)"],
  ["allow-missing-options", brief, 'if (value === undefined || value.trim() === "")', "if (false)"],
  ["skip-substitution", brief, "(_, name) => params[name]", "(match) => match"],
  ["skip-lessons", brief, ' + lessons.trimEnd()', ''],
  ["allow-empty-lessons", brief, 'if (lessons.trim() === "")', "if (false)"],
  ["allow-missing-lessons", brief, "if (error.inputError) throw error;\n    fail(`cannot read docs/LESSONS.md", "if (error.inputError) throw error;\n    lessons = 'lesson';\n    if (false) fail(`cannot read docs/LESSONS.md"],
  ["nondeterministic-output", brief, 'policy.trimEnd() + ', 'policy.trimEnd() + process.hrtime.bigint() + '],
  ["unknown-command-success", cli, ["process.exitCode = 2;", "} else"].join("\n"), ["process.exitCode = 0;", "} else"].join("\n")],
];

const dir = mkdtempSync(join(tmpdir(), "factory-brief-prove-"));
let failed = false;

function runTests() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const testDir = join(dir, "layers/2-agents/project/test");
  const tests = readdirSync(testDir).filter((f) => f.endsWith(".mjs")).sort().map((f) => join(testDir, f));
  return spawnSync(process.execPath, ["--test", "--test-reporter=tap", ...tests], {
    cwd: dir, env, encoding: "utf8", timeout: 60000,
  });
}

try {
  for (const path of [cli, policy, brief, "docs/LESSONS.md"]) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    cpSync(join(root, path), join(dir, path));
  }
  cpSync(join(root, "layers/2-agents/project/test"), join(dir, "layers/2-agents/project/test"), { recursive: true });

  const baseline = runTests();
  if (baseline.status !== 0 || !/^# fail 0$/m.test(baseline.stdout)) {
    console.error(baseline.stdout, baseline.stderr, baseline.error || "");
    throw new Error("baseline tests failed");
  }
  console.log("PASS baseline");

  let caught = 0;
  for (const [name, path, from, to] of mutants) {
    const file = join(dir, path);
    const original = readFileSync(file, "utf8");
    if (original.split(from).length !== 2) {
      console.error("ERROR mutant " + name + ": expected exactly one occurrence in " + path);
      failed = true;
      continue;
    }
    writeFileSync(file, original.replace(from, () => to));
    const result = runTests();
    writeFileSync(file, original);
    if (result.status === 1 && /ERR_ASSERTION/.test(result.stdout)) {
      caught++;
      console.log("CAUGHT mutant " + name);
    } else {
      failed = true;
      console.error((result.status === 0 ? "SURVIVED" : "ERROR") + " mutant " + name);
      if (result.status !== 0) console.error(result.stdout, result.stderr, result.error || "");
    }
  }
  console.log("prove-brief: " + caught + "/" + mutants.length + " mutants caught");
  if (failed) process.exitCode = 1;
} catch (error) {
  console.error("prove-brief: FAIL " + error.message);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
