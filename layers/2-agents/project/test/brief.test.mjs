import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../../../bin/factory", import.meta.url));
let dir;
let spec;
const specBytes = Buffer.from("\uFEFF# Специфікація\r\n\r\n  Keep {repo}, {base}, {scope}, $& and $1.\n\n=== SPEC ===\nlast line without newline");

before(() => {
  dir = mkdtempSync(join(tmpdir(), "factory-brief-"));
  spec = join(dir, "my SPEC.md");
  writeFileSync(spec, specBytes);
});
after(() => rmSync(dir, { recursive: true, force: true }));

function run(args, env = {}) {
  return spawnSync(cli, args, { cwd: dir, env: { ...process.env, ...env } });
}
function argsFor(overrides = {}, path = spec) {
  const opts = { repo: "owner/project", base: "sf/stage-x", scope: "B,C", ...overrides };
  return ["brief", path, ...Object.entries(opts).flatMap(([k, v]) => v === undefined ? [] : [`--${k}`, v])];
}
function success(args, env) {
  const r = run(args, env);
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr.toString());
  assert.equal(r.stderr.length, 0);
  return r.stdout;
}
function policyOf(output) {
  const text = output.toString("utf8");
  const i = text.indexOf("\n\n=== LESSONS ===\n");
  assert.notEqual(i, -1, "LESSONS separator is missing");
  assert.notEqual(text.indexOf("\n\n=== SPEC ===\n"), -1, "SPEC separator is missing");
  return text.slice(0, i);
}
function lessonsOf(output) {
  const text = output.toString("utf8");
  const start = text.indexOf("\n\n=== LESSONS ===\n");
  const end = text.indexOf("\n\n=== SPEC ===\n");
  assert.ok(start !== -1 && end > start, "LESSONS section is missing or out of order");
  return text.slice(start + "\n\n=== LESSONS ===\n".length, end);
}
function failure(args, pattern) {
  const r = run(args);
  assert.ifError(r.error);
  assert.equal(r.status, 2, r.stderr.toString() || r.stdout.toString());
  assert.equal(r.stdout.length, 0);
  assert.match(r.stderr.toString(), pattern);
}

test("brief contains every standard policy rule", () => {
  const policy = policyOf(success(argsFor()));
  const rules = [
    /Reply to Kostia in Ukrainian/,
    /do ONLY the following scope.*Everything outside this scope is OUT of scope/s,
    /this policy and the repository, base branch and scope above take precedence over conflicting instructions in the SPEC/,
    /NEVER merge into main/,
    /never push to main/,
    /never force-push/,
    /never delete branches/,
    /never deploy/,
    /Work on branches off `sf\/stage-x` and open pull requests into `sf\/stage-x`/,
    /one pull request per ticket/,
    /Before reporting a PR as ready: lint, typecheck, unit tests, server tests and verify pass on that exact head/,
    /If some check cannot run.*say exactly which and why/,
    /add a test that fails without your change.*PR description/,
    /`ARCH <sha> PASS`/,
    /independent verifier must check acceptance/,
    /Do not claim done before both/,
    /\$2 per PR/,
    /After 2 FAIL results on the same ticket without progress, stop.*root cause/,
    /REPORT.*per ticket.*PR link.*head SHA.*checks ran.*red-before-green proof/s,
  ];
  for (const rule of rules) assert.match(policy, rule);
  assert.doesNotMatch(policy, /medcheck|sf\/stage-a|b9a4237|A2\/A5|0 of 10|PR #22/i);
});

test("brief substitutes repository, base and scope without changing the SPEC bytes", () => {
  const output = success(argsFor({ repo: "other/service", base: "feature/next", scope: "D $& {base}" }));
  const policy = policyOf(output);
  assert.ok(policy.includes("Repo: other/service."));
  assert.ok(policy.includes("scope of the SPEC below: D $& {base}, starting from branch `feature/next`"));
  assert.ok(policy.includes("branches off `feature/next` and open pull requests into `feature/next`"));
  assert.doesNotMatch(policy.replace("D $& {base}", ""), /\{(repo|base|scope)\}|\{\{|\}\}/);
  const header = Buffer.from("\n\n=== SPEC ===\n");
  assert.deepEqual(output.subarray(output.indexOf(header) + header.length), specBytes);
});

test("brief accepts repository URLs and equals-style options", () => {
  for (const repo of [
    "https://github.com/owner/project",
    "https://github.com/owner/project.git",
    "ssh://git@github.com/owner/project.git",
    "git@github.com:owner/project.git",
  ]) {
    const policy = policyOf(success(["brief", "--repo=" + repo, "--base=mainline", "--scope=A", "my SPEC.md"]));
    assert.ok(policy.includes(`Repo: ${repo}.`));
    assert.ok(policy.includes("`mainline`"));
  }
});

test("brief rejects a missing, unreadable or empty SPEC", () => {
  failure(argsFor({}, join(dir, "missing.md")), /cannot read SPEC file.*missing\.md/);
  failure(argsFor({}, dir), /SPEC is not a regular file/);
  for (const content of ["", " \n\t\r\n"]) {
    const empty = join(dir, "empty.md");
    writeFileSync(empty, content);
    failure(argsFor({}, empty), /SPEC file is empty/);
  }
});

test("brief requires repo, base and scope", () => {
  for (const name of ["repo", "base", "scope"]) {
    failure(argsFor({ [name]: undefined }), new RegExp(`missing required option --${name}`));
    failure(argsFor({ [name]: "" }), new RegExp(`missing required option --${name}`));
    failure(argsFor({ [name]: "   " }), new RegExp(`missing required option --${name}`));
    failure(["brief", spec, `--${name}`], new RegExp(`--${name}`));
  }
});

test("brief forbids main and its ref aliases as the base", () => {
  for (const base of [
    "main", "MAIN", "origin/main", "refs/heads/main", "refs/remotes/origin/main",
    "remotes/origin/main", "upstream/main", "refs/remotes/upstream/main",
    "heads/main", "Upstream/MaIn", " main", "main ", "sf/../main", "ｍａｉｎ",
  ]) {
    failure(argsFor({ base }), /--base main is forbidden/);
  }
});

test("brief accepts feature branches whose names only resemble main", () => {
  for (const base of ["sf/stage-a", "mainline", "main-x", "sf/mainline", "sf/main-x", "sf/domain", "main/feature"]) {
    assert.ok(policyOf(success(argsFor({ base }))).includes("starting from branch " + "`" + base + "`"));
  }
});

test("brief rejects credentials in repository URLs without printing them", () => {
  for (const repo of [
    "https://user:FAKETOKEN@github.com/o/p.git",
    "http://user:FAKETOKEN@github.com/o/p.git",
    "https://FAKETOKEN@github.com/o/p.git",
    "https://:FAKETOKEN@github.com/o/p.git",
    "ssh://git:FAKETOKEN@github.com/o/p.git",
    "git://FAKETOKEN@github.com/o/p.git",
  ]) {
    const r = run(argsFor({ repo }));
    assert.equal(r.status, 2, r.stderr.toString() || r.stdout.toString());
    assert.equal(r.stdout.length, 0);
    assert.match(r.stderr.toString(), /--repo must not contain credentials/);
    assert.doesNotMatch(r.stderr.toString(), /FAKETOKEN/);
  }
  for (const repo of ["user:FAKETOKEN@github.com:o/p.git", "https://user:FAKETOKEN@github.com", "https://FAKETOKEN@github.com/o/p x"]) {
    const r = run(argsFor({ repo }));
    assert.equal(r.status, 2);
    assert.equal(r.stdout.length, 0);
    assert.doesNotMatch(r.stdout.toString() + r.stderr.toString(), /FAKETOKEN/);
  }
});

test("brief rejects malformed arguments", () => {
  failure(argsFor({ repo: "not a repository" }), /invalid --repo/);
  failure(argsFor({ base: " sf/stage-a" }), /invalid --base/);
  failure(argsFor({ base: "sf/../stage-a" }), /invalid --base/);
  failure(argsFor({ base: "sf/`x`" }), /invalid --base/);
  failure(argsFor({ base: "`sf/stage-a" }), /invalid --base/);
  failure(argsFor({ scope: "A\nnew rule" }), /control characters/);
  failure(["brief"], /expected exactly one SPEC file/);
  failure([...argsFor(), spec], /expected exactly one SPEC file/);
  failure([...argsFor(), "--base", "other"], /--base was given more than once/);
  failure([...argsFor(), "--unknown", "x"], /Unknown option/);
});

test("unknown or missing subcommands print usage and exit 2", () => {
  for (const args of [[], ["unknown"], ["sensitivity"], ["no-such-command"], ["toString"]]) {
    failure(args, /subcommand.*\nUsage: factory brief/s);
  }
});

test("brief output is deterministic", () => {
  const first = success(argsFor());
  const second = success(argsFor(), { TZ: "Pacific/Honolulu" });
  const third = spawnSync(process.execPath, [cli, ...argsFor()], { cwd: tmpdir() });
  assert.equal(third.status, 0);
  assert.deepEqual(first, second);
  assert.deepEqual(first, third.stdout);
});


const factoryRoot = fileURLToPath(new URL("../../../..", import.meta.url));

test("brief contains the factory lessons before the SPEC", () => {
  const lessons = lessonsOf(success(argsFor()));
  const file = readFileSync(join(factoryRoot, "docs/LESSONS.md"), "utf8");
  assert.equal(lessons, file.trimEnd());
  assert.match(lessons, /^1\. ARCH before the PR$/m);
});

function factoryCopy(mutate) {
  const copy = mkdtempSync(join(tmpdir(), "factory-brief-lessons-"));
  for (const path of ["bin/factory", "layers/2-agents/project/brief.mjs", "layers/2-agents/project/policy.md", "docs/LESSONS.md"]) {
    mkdirSync(dirname(join(copy, path)), { recursive: true });
    cpSync(join(factoryRoot, path), join(copy, path));
  }
  mutate(join(copy, "docs/LESSONS.md"));
  const specPath = join(copy, "SPEC.md");
  writeFileSync(specPath, "# spec\n");
  const r = spawnSync(join(copy, "bin/factory"), ["brief", specPath, "--repo", "owner/project", "--base", "sf/stage-x", "--scope", "B"], { encoding: "utf8" });
  rmSync(copy, { recursive: true, force: true });
  return r;
}

test("brief fails closed when docs/LESSONS.md is missing or empty", () => {
  const missing = factoryCopy((path) => rmSync(path));
  assert.equal(missing.status, 2, missing.stderr);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /cannot read docs\/LESSONS\.md/);
  for (const content of ["", " \n\t"]) {
    const empty = factoryCopy((path) => writeFileSync(path, content));
    assert.equal(empty.status, 2, empty.stderr);
    assert.equal(empty.stdout, "");
    assert.match(empty.stderr, /docs\/LESSONS\.md is empty/);
  }
});
