#!/usr/bin/env node
// Test-sensitivity gate: do a PR's tests actually check the PR's src/ and server/ change?
// 1. revert: src/ and server/ production files go back to the merge base, the PR's tests stay; the tests must fail.
// 2. mutations: Stryker on the changed production files (vitest only), else 1-2 built-in mutations of changed lines.
// PASS = revert made the tests fail AND mutation score >= SCORE_THRESHOLD.
// Usage: node layers/6-proof/test-sensitivity.mjs <repo-path-or-url> <pr-head> <base>
// Exit 0 PASS, 1 FAIL, 2 bad arguments or setup error.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const SCORE_THRESHOLD = 80;
const SOURCE_DIRS = ["src", "server"];
const TEST_FILE = /(^|\/)(testing|__tests__|__snapshots__)\/|\.(test|spec|stories)\.[cm]?[jt]sx?$|\.snap$/;
const MUTABLE_FILE = /\.[cm]?[jt]sx?$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const STRYKER = ["@stryker-mutator/core@10", "@stryker-mutator/vitest-runner@10"];
const TIMEOUT_MS = 20 * 60 * 1000;

class SetupError extends Error {}

// Target tests may keep SQLite files in the temp dir; a slow /tmp turns their 5 s timeouts into false failures.
function fastTempRoot() {
  try {
    const probe = mkdtempSync("/dev/shm/sf-sensitivity-probe-");
    rmSync(probe, { recursive: true, force: true });
    return "/dev/shm";
  } catch {
    return tmpdir();
  }
}
let childTmp = tmpdir();

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: TIMEOUT_MS,
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, CI: "1", TMPDIR: childTmp },
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

function git(cwd, args, check = true) {
  const r = run("git", args, cwd);
  if (check && r.code !== 0) throw new SetupError("git " + args.join(" ") + " failed: " + r.out.trim());
  return r;
}

// Resolve in the repository the user named, so origin/main means that repository's origin/main.
function resolveInSource(source, ref) {
  if (!ref || ref.startsWith("-")) throw new SetupError("bad ref: " + ref);
  const r = git(source, ["rev-parse", "--verify", "--quiet", ref + "^{commit}"], false);
  return r.code === 0 ? r.out.trim() : null;
}

function resolveCommit(dir, ref) {
  if (!ref || ref.startsWith("-")) throw new SetupError("bad ref: " + ref);
  const cands = [ref, "refs/remotes/origin/" + ref, "refs/remotes/local/" + ref, "refs/tags/" + ref];
  for (const cand of cands) {
    const r = git(dir, ["rev-parse", "--verify", "--quiet", cand + "^{commit}"], false);
    if (r.code === 0) return r.out.trim();
  }
  const fetched = git(dir, ["fetch", "--quiet", "origin", ref], false);
  const r = git(dir, ["rev-parse", "--verify", "--quiet", "FETCH_HEAD^{commit}"], false);
  if (fetched.code === 0 && r.code === 0) return r.out.trim();
  throw new SetupError("cannot resolve ref: " + ref);
}

function isSource(path) {
  return SOURCE_DIRS.some((d) => path.startsWith(d + "/")) && !TEST_FILE.test(path);
}

function changedSources(dir, baseSha, headSha) {
  const out = git(dir, ["diff", "--no-renames", "--name-only", "-z", baseSha + "..." + headSha, "--", ...SOURCE_DIRS]).out;
  return out.split("\0").filter(Boolean).filter(isSource);
}

function existsAt(dir, sha, path) {
  return git(dir, ["cat-file", "-e", sha + ":" + path], false).code === 0;
}

// Every changed production file goes back to its merge-base content; files the PR added are removed.
function revertSources(dir, mergeBase, files) {
  for (const f of files) {
    if (existsAt(dir, mergeBase, f)) git(dir, ["checkout", mergeBase, "--", f]);
    else rmSync(join(dir, f), { force: true });
  }
}

function restoreHead(dir) {
  git(dir, ["reset", "--hard", "--quiet", "HEAD"]);
  git(dir, ["clean", "-fdq", "--", ...SOURCE_DIRS]);
}

function testCommands(dir) {
  const scripts = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).scripts ?? {};
  const cmds = [];
  if (scripts["test:unit"]) cmds.push("test:unit");
  if (scripts["test:server"]) cmds.push("test:server");
  if (cmds.length === 0 && scripts.test) cmds.push("test");
  if (cmds.length === 0) throw new SetupError("no test script (test:unit, test:server or test)");
  return cmds;
}

function runTests(dir, cmds) {
  for (const c of cmds) {
    if (run("npm", ["run", "--silent", c], dir).code !== 0) return "fail";
  }
  return "pass";
}

function installDeps(dir) {
  if (existsSync(join(dir, "node_modules"))) return;
  const args = existsSync(join(dir, "package-lock.json")) ? ["ci"] : ["install"];
  const r = run("npm", [...args, "--no-audit", "--no-fund"], dir);
  if (r.code !== 0) throw new SetupError("npm " + args[0] + " failed: " + r.out.trim().slice(-2000));
}

function usesVitest(dir) {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  return Boolean(deps.vitest) && existsSync(join(dir, "node_modules", "vitest"));
}

// Stryker would otherwise also run browser projects (storybook); keep node projects only.
function strykerVitestConfig(dir, tmp) {
  const names = ["vitest.config", "vite.config"].flatMap((n) => ["ts", "mts", "js", "mjs"].map((e) => n + "." + e));
  const base = names.find((f) => existsSync(join(dir, f)));
  if (!base) return null;
  const file = join(tmp, "stryker-vitest.config.mjs");
  const lines = [
    "import base from " + JSON.stringify(join(dir, base)) + ";",
    "const cfg = base ?? {};",
    "if (cfg.test?.projects) {",
    "  cfg.test.projects = cfg.test.projects.filter((p) => !p?.test?.browser?.enabled);",
    "}",
    "export default cfg;",
    "",
  ];
  writeFileSync(file, lines.join("\n"));
  return file;
}

const DETECTED = new Set(["Killed", "Timeout"]);
const UNDETECTED = new Set(["Survived", "NoCoverage"]);

function scoreReport(report) {
  let caught = 0;
  let total = 0;
  for (const f of Object.values(report.files ?? {})) {
    for (const m of f.mutants ?? []) {
      if (DETECTED.has(m.status)) caught++;
      if (DETECTED.has(m.status) || UNDETECTED.has(m.status)) total++;
    }
  }
  return { caught, total };
}

function runStryker(dir, tmp, files) {
  const inst = run("npm", ["install", "--no-save", "--no-package-lock", "--no-audit", "--no-fund", ...STRYKER], dir);
  if (inst.code !== 0) return { error: "stryker install failed" };
  const reportPath = join(tmp, "mutation.json");
  const config = {
    testRunner: "vitest",
    mutate: files,
    thresholds: { high: SCORE_THRESHOLD, low: SCORE_THRESHOLD, break: null },
    reporters: ["json"],
    jsonReporter: { fileName: reportPath },
    tempDirName: join(tmp, "stryker-tmp"),
    disableTypeChecks: true,
    vitest: { related: false },
  };
  const vitestConfig = strykerVitestConfig(dir, tmp);
  if (vitestConfig) config.vitest.configFile = vitestConfig;
  const configPath = join(tmp, "stryker.config.json");
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  const bin = join(dir, "node_modules", ".bin", "stryker");
  const r = run(bin, ["run", configPath], dir);
  if (!existsSync(reportPath)) return { error: "stryker produced no report (exit " + r.code + "): " + r.out.trim().slice(-1500) };
  return scoreReport(JSON.parse(readFileSync(reportPath, "utf8")));
}

// Built-in fallback: simple mutations of lines the PR changed.
const RULES = [
  [/===/g, "!=="],
  [/!==/g, "==="],
  [/(?<![<>!=])==(?!=)/g, "!="],
  [/(?<![<!>=-])<=/g, ">"],
  [/(?<![<>=-])>=/g, "<"],
  [/(?<![<>=-])<(?![=<])/g, ">="],
  [/(?<![<>=-])>(?![=>])/g, "<="],
  [/&&/g, "||"],
  [/\|\|/g, "&&"],
  [/\btrue\b/g, "false"],
  [/\bfalse\b/g, "true"],
];

function changedLines(dir, baseSha, headSha, file) {
  const lines = new Set();
  const out = git(dir, ["diff", "-U0", baseSha + "..." + headSha, "--", file]).out;
  for (const m of out.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    for (let i = 0; i < count; i++) lines.add(start + i);
  }
  return [...lines].sort((a, b) => a - b);
}

function mutantsFor(text, lineNumbers) {
  const lines = text.split("\n");
  const mutants = [];
  for (const n of lineNumbers) {
    const line = lines[n - 1];
    if (line === undefined || /^\s*(\/\/|\*|import\b)/.test(line)) continue;
    const swap = (next) => {
      const copy = [...lines];
      copy[n - 1] = next;
      return copy.join("\n");
    };
    for (const [re, rep] of RULES) {
      re.lastIndex = 0;
      if (re.test(line)) {
        mutants.push({ line: n, mutated: swap(line.replace(re, rep)) });
        break;
      }
    }
    const ret = line.match(/^(\s*return\s+)(?!undefined\s*;)(.+);\s*$/);
    if (ret) mutants.push({ line: n, mutated: swap(ret[1] + "undefined;") });
  }
  return mutants;
}

function runFallback(dir, baseSha, headSha, files, cmds) {
  const candidates = [];
  for (const file of files) {
    const path = join(dir, file);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8");
    for (const m of mutantsFor(text, changedLines(dir, baseSha, headSha, file))) candidates.push({ path, text, ...m });
  }
  const chosen = candidates.slice(0, 2);
  let caught = 0;
  for (const m of chosen) {
    writeFileSync(m.path, m.mutated);
    if (runTests(dir, cmds) === "fail") caught++;
    writeFileSync(m.path, m.text);
  }
  restoreHead(dir);
  return { caught, total: chosen.length };
}

function prepareCheckout(repo, head, base, tmp) {
  const dir = join(tmp, "repo");
  const isUrl = /^[a-z]+:\/\//.test(repo) || repo.startsWith("git@");
  const source = isUrl ? repo : resolve(repo);
  if (!isUrl && !existsSync(source)) throw new SetupError("repo not found: " + repo);
  const cloned = run("git", ["clone", "--quiet", "--no-checkout", source, dir], tmp);
  if (cloned.code !== 0) throw new SetupError("clone failed: " + cloned.out.trim());
  if (!isUrl) git(dir, ["fetch", "--quiet", source, "+refs/heads/*:refs/remotes/local/*"], false);
  const headSha = (!isUrl && resolveInSource(source, head)) || resolveCommit(dir, head);
  const baseSha = (!isUrl && resolveInSource(source, base)) || resolveCommit(dir, base);
  git(dir, ["checkout", "--quiet", "--detach", headSha]);
  return { dir, headSha, baseSha };
}

export function sensitivity(repo, head, base) {
  const tmp = mkdtempSync(join(fastTempRoot(), "sf-sensitivity-"));
  childTmp = tmp;
  try {
    const { dir, headSha, baseSha } = prepareCheckout(repo, head, base, tmp);
    const mergeBase = git(dir, ["merge-base", baseSha, headSha]).out.trim();
    const files = changedSources(dir, baseSha, headSha);
    const result = {
      repo,
      head: headSha,
      base: baseSha,
      mergeBase,
      changedSources: files,
      baseline: null,
      revertFailed: false,
      mode: null,
      caught: 0,
      total: 0,
      score: 0,
      threshold: SCORE_THRESHOLD,
      verdict: "FAIL",
      reasons: [],
    };
    if (files.length === 0) {
      result.reasons.push("PR changes no src/ or server/ production files");
      return result;
    }
    installDeps(dir);
    const cmds = testCommands(dir);
    result.tests = cmds;
    result.baseline = runTests(dir, cmds);
    if (result.baseline !== "pass") {
      result.reasons.push("tests fail on the PR head itself; sensitivity cannot be judged");
      return result;
    }

    revertSources(dir, mergeBase, files);
    result.revertFailed = runTests(dir, cmds) === "fail";
    restoreHead(dir);
    if (!result.revertFailed) result.reasons.push("tests are insensitive to the change: they pass with src/ and server/ reverted to base");

    let counts;
    const mutable = files.filter((f) => MUTABLE_FILE.test(f) && !DECLARATION_FILE.test(f));
    result.mutatedFiles = mutable;
    if (mutable.length === 0) {
      result.reasons.push("PR changes no JS/TS production files, so no mutants can be produced");
      return result;
    }
    if (usesVitest(dir)) {
      const s = runStryker(dir, tmp, mutable);
      if (!s.error) {
        result.mode = "stryker";
        counts = s;
      } else {
        result.strykerError = s.error;
      }
    }
    if (!counts) {
      result.mode = "fallback";
      counts = runFallback(dir, mergeBase, headSha, mutable, cmds);
    }
    result.caught = counts.caught;
    result.total = counts.total;
    result.score = counts.total === 0 ? 0 : Math.round((counts.caught / counts.total) * 1000) / 10;
    if (counts.total === 0) result.reasons.push("no mutants were produced for the changed lines");
    else if (result.score < SCORE_THRESHOLD) result.reasons.push("mutation score " + result.score + "% is below " + SCORE_THRESHOLD + "%");

    if (result.revertFailed && counts.total > 0 && result.score >= SCORE_THRESHOLD) result.verdict = "PASS";
    return result;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function summary(r) {
  const lines = [
    "sensitivity: " + r.verdict,
    "  head " + r.head + " base " + r.base,
    "  changed src/server files: " + r.changedSources.length,
    "  revertFailed: " + r.revertFailed,
    "  mutations: mode=" + (r.mode ?? "none") + " caught=" + r.caught + "/" + r.total + " score=" + r.score + "% threshold=" + r.threshold + "%",
    ...r.reasons.map((x) => "  reason: " + x),
  ];
  if (r.strykerError) lines.push("  stryker unavailable, fallback used: " + r.strykerError.split("\n")[0]);
  return lines.join("\n");
}

function main(argv) {
  if (argv.length !== 3) {
    console.error("usage: node layers/6-proof/test-sensitivity.mjs <repo-path-or-url> <pr-head> <base>");
    return 2;
  }
  try {
    const r = sensitivity(argv[0], argv[1], argv[2]);
    console.log(JSON.stringify(r, null, 2));
    console.error(summary(r));
    return r.verdict === "PASS" ? 0 : 1;
  } catch (e) {
    console.error("sensitivity: ERROR " + (e instanceof Error ? e.message : String(e)));
    return e instanceof SetupError ? 2 : 1;
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exit(main(process.argv.slice(2)));
}
