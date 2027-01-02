#!/usr/bin/env node
// Test-sensitivity gate: do a PR's tests actually check the PR's src/ and server/ change?
// 1. revert: src/ and server/ production files go back to the merge base, the PR's tests stay; the tests must fail.
// 2. mutations: Stryker on the changed production files (vitest only), else 1-2 built-in mutations of changed lines.
// PASS = Stryker ran AND mutation score >= SCORE_THRESHOLD AND revert made the tests fail.
// Test-only PR (no production file, at least one test, any other files): Stryker on the production files imported by the changed tests; never PASS, a human decides.
// PR with no production file and no test: PASS, nothing to measure.
// PR whose production files have no JS/TS: the test:sensitivity-visual script of the repo must fail with the change reverted; no script is FAIL.
//   Any failure of that script after the revert counts as caught, a build error too: the gate cannot tell them apart.
// Comment-only PR (JS/TS with the same syntax tree, styles that differ only in comments or blank lines) with no changed test: NO_CODE_CHANGE.
// A comment-only or style PR that also changes tests: the tests are measured as in a test-only PR, on the files they import at the head or at the merge base.
// Changed tests that cannot be measured (only stories, or no import of a production file at either commit): INCONCLUSIVE, a human decides.
//   When some changed tests are measured and others are not, unmeasuredTests in the JSON names the others.
// Usage: node layers/6-proof/test-sensitivity.mjs <repo-path-or-url> <pr-head> <base>
// Exit codes:
//   0   PASS
//   1   FAIL or unexpected error
//   2   bad arguments or setup error
//   3   INCONCLUSIVE: fallback mutations, a test-only PR, or changed tests that cannot be measured; a human must review
//   4   NO_CODE_CHANGE: only comments or formatting changed in production code
//   130 interrupted by SIGINT
//   143 interrupted by SIGTERM
// Temporary files: SF_SENSITIVITY_TMP if set, else /dev/shm if writable and executable, else the OS temp dir.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

export const SCORE_THRESHOLD = 80;
const SOURCE_DIRS = ["src", "server"];
const VISUAL_SCRIPT = "test:sensitivity-visual";
const TEST_FILE = /(^|\/)(testing|__tests__|__snapshots__)\/|\.(test|spec|stories)\.[cm]?[jt]sx?$|\.snap$/;
const MUTABLE_FILE = /\.[cm]?[jt]sx?$/;
const STORY_FILE = /\.stories\.[cm]?[jt]sx?$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const STRYKER = ["@stryker-mutator/core@10", "@stryker-mutator/vitest-runner@10"];
const TIMEOUT_MS = 20 * 60 * 1000;

class SetupError extends Error {}

const tempDirs = new Set();
const SIGNALS = { SIGINT: 130, SIGTERM: 143 };
const EXIT_CODES = { PASS: 0, FAIL: 1, INCONCLUSIVE: 3, NO_CODE_CHANGE: 4 };
let activeChild = null;
let interruptCode = 0;

function removeTemp(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  tempDirs.delete(dir);
}

function killGroup(child) {
  if (!child?.pid) return;
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    // The process group has already exited.
  }
}

function cleanup() {
  killGroup(activeChild);
  for (const dir of [...tempDirs]) removeTemp(dir);
}

function onSignal(signal) {
  interruptCode = SIGNALS[signal];
  if (activeChild) killGroup(activeChild);
  else {
    cleanup();
    process.exit(interruptCode);
  }
}

process.on("exit", cleanup);

function tempDir(root, prefix) {
  const dir = mkdtempSync(join(root, prefix));
  tempDirs.add(dir);
  return dir;
}

function usableTemp(root) {
  let probe;
  try {
    probe = tempDir(root, "sf-sensitivity-probe-");
    const script = join(probe, "probe");
    writeFileSync(script, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    return spawnSync(script, [], { stdio: "ignore", timeout: 5000 }).status === 0;
  } catch {
    return false;
  } finally {
    if (probe) removeTemp(probe);
  }
}

// Target tests may keep SQLite files in the temp dir; a slow /tmp turns their 5 s timeouts into false failures.
function fastTempRoot() {
  const override = process.env.SF_SENSITIVITY_TMP;
  if (override) {
    const root = resolve(override);
    if (!usableTemp(root)) throw new SetupError("SF_SENSITIVITY_TMP is not a writable directory that allows executing files: " + override);
    return root;
  }
  return usableTemp("/dev/shm") ? "/dev/shm" : tmpdir();
}
let childTmp = tmpdir();

async function run(cmd, args, cwd) {
  return new Promise((done) => {
    const child = spawn(cmd, args, {
      cwd,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "1", TMPDIR: childTmp },
    });
    activeChild = child;
    const stdout = [];
    const stderr = [];
    let size = 0;
    let failed = false;
    let finished = false;
    const timer = setTimeout(() => {
      failed = true;
      killGroup(child);
    }, TIMEOUT_MS);
    const collect = (chunks) => (data) => {
      size += data.length;
      if (size > 256 * 1024 * 1024) {
        failed = true;
        killGroup(child);
      } else chunks.push(data);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", () => {
      failed = true;
    });
    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      activeChild = null;
      if (interruptCode) {
        cleanup();
        process.exit(interruptCode);
      }
      const outText = Buffer.concat(stdout).toString("utf8");
      done({ code: failed ? 1 : code ?? 1, stdout: outText, out: outText + Buffer.concat(stderr).toString("utf8") });
    });
  });
}

async function git(cwd, args, check = true) {
  const r = await run("git", args, cwd);
  if (check && r.code !== 0) throw new SetupError("git " + args.join(" ") + " failed: " + r.out.trim());
  return r;
}

// Resolve in the repository the user named, so origin/main means that repository's origin/main.
async function resolveInSource(source, ref) {
  if (!ref || ref.startsWith("-")) throw new SetupError("bad ref: " + ref);
  const r = await git(source, ["rev-parse", "--verify", "--quiet", ref + "^{commit}"], false);
  return r.code === 0 ? r.out.trim() : null;
}

async function resolveCommit(dir, ref) {
  if (!ref || ref.startsWith("-")) throw new SetupError("bad ref: " + ref);
  const cands = [ref, "refs/remotes/origin/" + ref, "refs/remotes/local/" + ref, "refs/tags/" + ref];
  for (const cand of cands) {
    const r = await git(dir, ["rev-parse", "--verify", "--quiet", cand + "^{commit}"], false);
    if (r.code === 0) return r.out.trim();
  }
  const fetched = await git(dir, ["fetch", "--quiet", "origin", ref], false);
  const r = await git(dir, ["rev-parse", "--verify", "--quiet", "FETCH_HEAD^{commit}"], false);
  if (fetched.code === 0 && r.code === 0) return r.out.trim();
  throw new SetupError("cannot resolve ref: " + ref);
}

function isSource(path) {
  return SOURCE_DIRS.some((d) => path.startsWith(d + "/")) && !TEST_FILE.test(path);
}

async function changedSources(dir, baseSha, headSha) {
  const out = (await git(dir, ["diff", "--no-renames", "--name-only", "-z", baseSha + "..." + headSha, "--", ...SOURCE_DIRS])).out;
  return out.split("\0").filter(Boolean).filter(isSource);
}

async function existsAt(dir, sha, path) {
  return (await git(dir, ["cat-file", "-e", sha + ":" + path], false)).code === 0;
}

// Every changed production file goes back to its merge-base content; files the PR added are removed.
async function revertSources(dir, mergeBase, files) {
  for (const f of files) {
    if (await existsAt(dir, mergeBase, f)) await git(dir, ["checkout", mergeBase, "--", f]);
    else rmSync(join(dir, f), { force: true });
  }
}

async function restoreHead(dir) {
  await git(dir, ["reset", "--hard", "--quiet", "HEAD"]);
  await git(dir, ["clean", "-fdq", "--", ...SOURCE_DIRS]);
}

// Production files with no JS/TS (styles, fonts) give Stryker nothing to mutate. The revert is their one mutant:
// the repo's VISUAL_SCRIPT must pass on the PR head and fail with the files back at the merge base.
async function visualRevert(dir, mergeBase, styles, result) {
  result.changeKind = "no-js";
  result.mutatedFiles = [];
  const scripts = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).scripts ?? {};
  if (!scripts[VISUAL_SCRIPT]) {
    result.reasons.push("PR changes no JS/TS production files, and package.json has no " + VISUAL_SCRIPT + " script to check the change with");
    return result;
  }
  result.tests = [VISUAL_SCRIPT];
  result.mode = "visual-revert";
  if ((await runTests(dir, [VISUAL_SCRIPT])) !== "pass") {
    result.reasons.push(VISUAL_SCRIPT + " fails on the PR head itself; sensitivity cannot be judged");
    return result;
  }
  await revertSources(dir, mergeBase, styles);
  result.revertFailed = (await runTests(dir, [VISUAL_SCRIPT])) === "fail";
  await restoreHead(dir);
  result.total = 1;
  if (!result.revertFailed) {
    result.reasons.push(VISUAL_SCRIPT + " is insensitive to the change: it passes with src/ and server/ reverted to base");
    return result;
  }
  result.caught = 1;
  result.score = 100;
  result.verdict = "PASS";
  return result;
}

// True when a stylesheet differs from the merge base only in comments, blank lines or spaces at a line end.
// Other spaces can carry meaning (".a .b" against ".a.b", the text of a string), so they count as a change.
// A comment inside a line stays as a mark, because "0/* x */5px" and "05px" are different values.
function bareStyle(css) {
  if (/["'][^"'\n]*\/\*/.test(css) || /url\([^)"']*\/\*/i.test(css) || css.includes("\\")) return null;
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "/**/")
    .split("\n")
    .map((line) => line.replace(/(\s|\/\*\*\/)+$/, ""))
    .filter((line) => line.replace(/\/\*\*\//g, "").trim() !== "")
    .join("\n");
}

async function sameStyle(dir, mergeBase, file) {
  if (!(await existsAt(dir, mergeBase, file)) || !existsSync(join(dir, file))) return false;
  const before = bareStyle((await git(dir, ["show", mergeBase + ":" + file])).stdout);
  return before !== null && before === bareStyle(readFileSync(join(dir, file), "utf8"));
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

async function runTests(dir, cmds) {
  for (const c of cmds) {
    if ((await run("npm", ["run", "--silent", c], dir)).code !== 0) return "fail";
  }
  return "pass";
}

async function installDeps(dir) {
  if (existsSync(join(dir, "node_modules"))) return;
  const args = existsSync(join(dir, "package-lock.json")) ? ["ci"] : ["install"];
  const r = await run("npm", [...args, "--no-audit", "--no-fund"], dir);
  if (r.code !== 0) throw new SetupError("npm " + args[0] + " failed: " + r.out.trim().slice(-2000));
}

function usesVitest(dir) {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const deps = { ...pkg.peerDependencies, ...pkg.optionalDependencies, ...pkg.dependencies, ...pkg.devDependencies };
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

async function runStryker(dir, tmp, files) {
  const inst = await run("npm", ["install", "--no-save", "--no-package-lock", "--no-audit", "--no-fund", ...STRYKER], dir);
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
  const r = await run(bin, ["run", configPath], dir);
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

async function changedLines(dir, baseSha, headSha, file) {
  const lines = new Set();
  const out = (await git(dir, ["diff", "-U0", baseSha + "..." + headSha, "--", file])).out;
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

async function runFallback(dir, baseSha, headSha, files, cmds, wholeFiles = false) {
  const candidates = [];
  for (const file of files) {
    const path = join(dir, file);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8");
    const numbers = wholeFiles ? text.split("\n").map((_, i) => i + 1) : await changedLines(dir, baseSha, headSha, file);
    for (const m of mutantsFor(text, numbers)) candidates.push({ path, text, ...m });
  }
  const chosen = candidates.slice(0, 2);
  let caught = 0;
  for (const m of chosen) {
    writeFileSync(m.path, m.mutated);
    if (await runTests(dir, cmds) === "fail") caught++;
    writeFileSync(m.path, m.text);
  }
  await restoreHead(dir);
  return { caught, total: chosen.length };
}

function isTest(path) {
  return TEST_FILE.test(path) || /^(tests?|__tests__)\/.*\.[cm]?[jt]sx?$/.test(path);
}

function isMutable(path) {
  return MUTABLE_FILE.test(path) && !DECLARATION_FILE.test(path);
}

// Prefer a parser installed in the target project; the factory's own installation is a fallback.
async function loadParser(dir) {
  const target = createRequire(join(dir, "package.json"));
  const loaders = [target];
  try {
    loaders.push(createRequire(target.resolve("vitest")));
  } catch {}
  loaders.push(createRequire(import.meta.url));
  for (const loader of loaders) {
    for (const name of ["vite", "oxc-parser"]) {
      let mod;
      try {
        mod = await import(pathToFileURL(loader.resolve(name)).href);
      } catch {
        continue;
      }
      if (typeof mod.parseSync !== "function") continue;
      return (file, text) => {
        try {
          let parsed = mod.parseSync(file, text);
          if (parsed.errors?.length && file.endsWith(".js")) parsed = mod.parseSync(file + "x", text);
          return parsed.errors?.length ? null : parsed.program;
        } catch {
          return null;
        }
      };
    }
  }
  return null;
}

function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  visit(node);
  for (const value of Object.values(node)) walk(value, visit);
}

function jsxWhitespaceIgnored(text) {
  return text.includes("\n") && /^[ \t\r\n]*$/.test(text);
}

function astText(program) {
  return JSON.stringify(program, (key, value) => {
    if (key === "start" || key === "end" || key === "loc" || key === "range") return undefined;
    if (typeof value === "bigint") return String(value);
    if (key === "children" && Array.isArray(value)) {
      // JSX discards comment-only expressions and whitespace containing a line break.
      // A same-line space between expressions is rendered and must stay significant.
      const jsx = value.some((c) => c?.type?.startsWith("JSX"));
      if (jsx) {
        return value.filter((c) => !(c?.type === "JSXExpressionContainer" && c.expression?.type === "JSXEmptyExpression") &&
          !(c?.type === "JSXText" && jsxWhitespaceIgnored(c.value)));
      }
    }
    return value;
  });
}

async function sameCode(dir, mergeBase, file, parse) {
  if (!parse || !MUTABLE_FILE.test(file)) return null;
  if (!(await existsAt(dir, mergeBase, file)) || !existsSync(join(dir, file))) return false;
  const before = (await git(dir, ["show", mergeBase + ":" + file])).stdout;
  const after = readFileSync(join(dir, file), "utf8");
  const a = parse(file, before);
  const b = parse(file, after);
  if (!a || !b) return false;
  return astText(a) === astText(b);
}

function resolveImport(dir, from, spec) {
  if (typeof spec !== "string" || !(spec.startsWith("./") || spec.startsWith("../"))) return null;
  const target = resolve(dir, dirname(from), spec.split("?")[0]);
  if (!target.startsWith(dir + sep)) return null;
  const candidates = [target];
  const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
  const tsEquivalent = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };
  for (const [ext, replacements] of Object.entries(tsEquivalent)) {
    if (target.endsWith(ext)) candidates.push(...replacements.map((r) => target.slice(0, -ext.length) + r));
  }
  candidates.push(...extensions.map((e) => target + e), ...extensions.map((e) => join(target, "index" + e)));
  const found = candidates.find((c) => existsSync(c) && statSync(c).isFile());
  if (!found) return null;
  return found.slice(dir.length + 1).split(sep).join("/");
}

function moduleRequests(program) {
  const specs = [];
  if (!program) return null;
  walk(program, (node) => {
    if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration", "ImportExpression"].includes(node.type)) {
      if (node.importKind === "type" || node.exportKind === "type") return;
      if (typeof node.source?.value === "string") specs.push(node.source.value);
    } else if (node.type === "CallExpression") {
      const c = node.callee;
      const mock = c?.type === "MemberExpression" && ["vi", "jest"].includes(c.object?.name) &&
        ["mock", "doMock", "importActual", "requireActual"].includes(c.property?.name);
      if ((c?.type === "Identifier" && c.name === "require") || mock) {
        if (typeof node.arguments?.[0]?.value === "string") specs.push(node.arguments[0].value);
      }
    }
  });
  return specs;
}

// The production files that the tests import, at the head and at the merge base.
// The merge base counts so that a test which lost its imports, or was deleted, still names the code it covered.
async function importedProduction(dir, mergeBase, tests, parse) {
  const found = new Set();
  for (const file of tests) {
    if (!MUTABLE_FILE.test(file)) continue;
    const texts = [];
    if (existsSync(join(dir, file))) texts.push(readFileSync(join(dir, file), "utf8"));
    if (await existsAt(dir, mergeBase, file)) texts.push((await git(dir, ["show", mergeBase + ":" + file])).stdout);
    for (const text of texts) {
      let specs = moduleRequests(parse ? parse(file, text) : null);
      if (!specs) {
        specs = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g)].map((m) => m[1]);
      }
      for (const spec of specs) {
        const target = resolveImport(dir, file, spec);
        if (target && isSource(target) && isMutable(target)) found.add(target);
      }
    }
  }
  return [...found].sort();
}

// Stryker reads directives from comments: "Stryker disable [next-line] <mutators>: reason".
// Policy: only "// Stryker disable next-line <one mutator>: <reason>" is allowed; every other disable is broad.
const STRYKER_DIRECTIVE = /^\s?Stryker (disable|restore)(?: (next-line))? ([a-zA-Z, ]+)(?::(.+)?)?/;

function broadDisables(text) {
  const broad = [];
  // Scan the source text directly so quotes in JSX or regex literals cannot hide a directive.
  // Identical directive text inside a string is also rejected.
  const pattern = /(\/\/|\/\*)(?=\s?Stryker disable)/g;
  for (const match of text.matchAll(pattern)) {
    const start = match.index + 2;
    const block = match[1] === "/*";
    // In a block comment the directive may follow a single newline.
    const lineStart = block && start < text.length && /\s/.test(text[start]) ? start + 1 : start;
    let end = text.indexOf("\n", lineStart);
    if (end === -1) end = text.length;
    if (block) {
      const close = text.indexOf("*/", start);
      if (close !== -1 && close < end) end = close;
    }
    const value = text.slice(start, end);
    const m = STRYKER_DIRECTIVE.exec(value);
    if (!m || m[1] !== "disable") continue;
    const mutators = m[3].split(",").map((x) => x.trim()).filter(Boolean);
    const reason = (m[4] ?? "").trim();
    const allowed = !block && m[2] === "next-line" && mutators.length === 1 &&
      mutators[0].toLowerCase() !== "all" && reason !== "";
    if (!allowed) broad.push(value.trim().replace(/\s+/g, " "));
  }
  return broad;
}

async function newBroadDisables(dir, mergeBase, headSha) {
  const listed = (await git(dir, ["ls-tree", "-r", "--name-only", "-z", headSha, "--", ...SOURCE_DIRS])).stdout;
  // A renamed file keeps its base path, so its old disables are still "in the base".
  const renamedFrom = new Map();
  const status = (await git(dir, ["diff", "--name-status", "-M", "-z", mergeBase, headSha, "--", ...SOURCE_DIRS])).stdout.split("\0");
  for (let i = 0; i < status.length && status[i]; ) {
    if (status[i].startsWith("R")) {
      renamedFrom.set(status[i + 2], status[i + 1]);
      i += 3;
    } else i += 2;
  }
  const found = [];
  for (const file of listed.split("\0").filter((f) => f && isSource(f) && isMutable(f))) {
    const head = broadDisables((await git(dir, ["show", headSha + ":" + file])).stdout);
    if (head.length === 0) continue;
    const basePath = renamedFrom.get(file) ?? file;
    const base = (await existsAt(dir, mergeBase, basePath)) ? broadDisables((await git(dir, ["show", mergeBase + ":" + basePath])).stdout) : [];
    for (const d of head) {
      const at = base.indexOf(d);
      if (at === -1) found.push(file + ": " + d);
      else base.splice(at, 1);
    }
  }
  return found;
}

async function prepareCheckout(repo, head, base, tmp) {
  const dir = join(tmp, "repo");
  const isUrl = /^[a-z]+:\/\//.test(repo) || repo.startsWith("git@");
  const source = isUrl ? repo : resolve(repo);
  if (!isUrl && !existsSync(source)) throw new SetupError("repo not found: " + repo);
  const cloned = await run("git", ["clone", "--quiet", "--no-checkout", source, dir], tmp);
  if (cloned.code !== 0) throw new SetupError("clone failed: " + cloned.out.trim());
  if (!isUrl) await git(dir, ["fetch", "--quiet", source, "+refs/heads/*:refs/remotes/local/*"], false);
  const headSha = (!isUrl && await resolveInSource(source, head)) || await resolveCommit(dir, head);
  const baseSha = (!isUrl && await resolveInSource(source, base)) || await resolveCommit(dir, base);
  await git(dir, ["checkout", "--quiet", "--detach", headSha]);
  return { dir, headSha, baseSha };
}

export async function sensitivity(repo, head, base) {
  for (const signal of Object.keys(SIGNALS)) process.on(signal, onSignal);
  try {
    return await checkSensitivity(repo, head, base);
  } finally {
    cleanup();
    for (const signal of Object.keys(SIGNALS)) process.off(signal, onSignal);
    childTmp = tmpdir();
  }
}

async function checkSensitivity(repo, head, base) {
  const tmp = tempDir(fastTempRoot(), "sf-sensitivity-");
  childTmp = tmp;
  const { dir, headSha, baseSha } = await prepareCheckout(repo, head, base, tmp);
  const mergeBase = (await git(dir, ["merge-base", baseSha, headSha])).out.trim();
  const files = await changedSources(dir, baseSha, headSha);
  const all = (await git(dir, ["diff", "--no-renames", "--name-only", "-z", baseSha + "..." + headSha])).stdout.split("\0").filter(Boolean);
  const tests = all.filter(isTest);
  const result = {
    repo,
    head: headSha,
    base: baseSha,
    mergeBase,
    changedSources: files,
    changeKind: "code",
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
  const broad = await newBroadDisables(dir, mergeBase, headSha);
  if (broad.length > 0) {
    result.reasons.push("broad Stryker disable added by the PR; only // Stryker disable next-line <mutator>: <reason> is allowed: " + broad.join("; "));
    return result;
  }
  const testOnly = files.length === 0 && tests.length > 0;
  if (testOnly) {
    result.changeKind = "test-only";
    result.changedTests = tests;
    result.revertSkipped = true;
  } else if (files.length === 0) {
    result.changeKind = "no-production-or-test-change";
    result.revertSkipped = true;
    result.score = 100;
    result.verdict = "PASS";
    result.reasons.push("PR changes no src/ or server/ production files and no tests; there is nothing to measure");
    return result;
  }
  await installDeps(dir);

  let parse = null;
  const styleOnly = !testOnly && !files.some(isMutable);
  if (tests.length > 0 || files.some((f) => MUTABLE_FILE.test(f))) parse = await loadParser(dir);
  if (!parse && files.some((f) => MUTABLE_FILE.test(f))) result.parserUnavailable = true;

  // Unchanged: every changed file outside the tests and the .md files holds the same code or styles as at the merge base.
  const others = all.filter((f) => !isTest(f) && !/\.md$/i.test(f));
  let unchanged = !testOnly && others.length > 0;
  for (const f of unchanged ? others : []) {
    const same = /\.css$/i.test(f) ? await sameStyle(dir, mergeBase, f) : await sameCode(dir, mergeBase, f, parse);
    if (same !== true) {
      unchanged = false;
      break;
    }
  }
  if (unchanged && tests.length === 0) {
    result.changeKind = "comment-only";
    result.revertSkipped = true;
    result.verdict = "NO_CODE_CHANGE";
    result.reasons.push("code is unchanged apart from comments or formatting; revert and mutation testing were not run");
    return result;
  }
  if (unchanged) {
    result.changeKind = "test-only";
    result.revertSkipped = true;
    // The comments of the merge base come back, so that a comment of the PR cannot switch a mutant off.
    await revertSources(dir, mergeBase, result.changedSources.filter(isMutable));
    result.reasons.push("production code is unchanged apart from comments or formatting, so only the changed tests are measured");
  } else if (styleOnly) {
    await visualRevert(dir, mergeBase, files, result);
    if (result.verdict !== "PASS" || tests.length === 0) return result;
    result.verdict = "FAIL";
  }
  // A change of styles or comments that comes with changed tests is measured from here as a test-only change.
  const testsOnly = testOnly || unchanged || styleOnly;
  if (testsOnly) result.changedTests = tests;

  const unitTests = tests.filter((f) => !STORY_FILE.test(f));
  const imported = new Map();
  for (const t of testsOnly ? unitTests : []) imported.set(t, await importedProduction(dir, mergeBase, [t], parse));
  const mutable = testsOnly ? [...new Set([...imported.values()].flat())].sort() : files.filter(isMutable);
  const unmeasured = testsOnly ? tests.filter((t) => !imported.get(t)?.length) : [];
  if (unmeasured.length > 0) result.unmeasuredTests = unmeasured;
  if (mutable.length === 0) {
    result.verdict = "INCONCLUSIVE";
    result.reasons.push(unitTests.length === 0
      ? "the unit tests do not run the changed stories, so the stories are not measured; a human decides"
      : "the changed tests import no JS/TS production files from src/ or server/, at the head or at the merge base, so no mutants can be produced; a human decides");
    return result;
  }
  if (unmeasured.length > 0) result.reasons.push("not measured, because they are stories or import no production file: " + unmeasured.join(", "));
  result.mutatedFiles = mutable;
  result.mode = null;
  result.caught = 0;
  result.total = 0;
  result.score = 0;

  const cmds = testCommands(dir);
  result.tests = cmds;
  result.baseline = await runTests(dir, cmds);
  if (result.baseline !== "pass") {
    result.reasons.push("tests fail on the PR head itself; sensitivity cannot be judged");
    return result;
  }

  if (!testsOnly) {
    await revertSources(dir, mergeBase, files);
    result.revertFailed = (await runTests(dir, cmds)) === "fail";
    await restoreHead(dir);
    if (!result.revertFailed) result.reasons.push("tests are insensitive to the change: they pass with src/ and server/ reverted to base");
  }

  let counts;
  if (usesVitest(dir)) {
    const s = await runStryker(dir, tmp, mutable);
    if (!s.error) {
      result.mode = "stryker";
      counts = s;
    } else {
      result.strykerError = s.error;
    }
  }
  if (!counts) {
    result.mode = "fallback";
    counts = await runFallback(dir, mergeBase, headSha, mutable, cmds, testsOnly);
  }
  result.caught = counts.caught;
  result.total = counts.total;
  result.score = counts.total === 0 ? 0 : Math.round((counts.caught / counts.total) * 1000) / 10;
  if (counts.total === 0) result.reasons.push(testsOnly ? "no mutants were produced for the imported production files" : "no mutants were produced for the changed lines");
  else if (result.score < SCORE_THRESHOLD) result.reasons.push("mutation score " + result.score + "% is below " + SCORE_THRESHOLD + "%");

  const revertOk = testsOnly || result.revertFailed;
  if (revertOk && counts.total > 0 && result.score >= SCORE_THRESHOLD) {
    if (result.mode === "stryker") result.verdict = "PASS";
    else {
      result.verdict = "INCONCLUSIVE";
      result.reasons.push("fallback mutations cannot give PASS; a human must review this result");
    }
  }
  if (testsOnly) {
    if (result.verdict === "PASS") result.verdict = "INCONCLUSIVE";
    if (result.verdict === "INCONCLUSIVE") {
      result.reasons.push("test-only: the target's connection to the ticket isn't checked, a human decides");
    }
  }
  return result;
}

function summary(r) {
  const lines = [
    "sensitivity: " + r.verdict,
    "  head " + r.head + " base " + r.base,
    "  changed src/server files: " + r.changedSources.length,
    "  changeKind: " + r.changeKind,
    "  revertFailed: " + (r.revertSkipped ? "skipped" : r.revertFailed),
    "  mutations: mode=" + (r.mode ?? "none") + " caught=" + r.caught + "/" + r.total + " score=" + r.score + "% threshold=" + r.threshold + "%",
    ...(r.changeKind === "test-only" ? ["  target files: " + ((r.mutatedFiles ?? []).join(", ") || "none")] : []),
    ...r.reasons.map((x) => "  reason: " + x),
  ];
  if (r.strykerError) lines.push("  stryker unavailable, fallback used: " + r.strykerError.split("\n")[0]);
  return lines.join("\n");
}

async function main(argv) {
  if (argv.length !== 3) {
    console.error("usage: node layers/6-proof/test-sensitivity.mjs <repo-path-or-url> <pr-head> <base>");
    return 2;
  }
  try {
    const r = await sensitivity(argv[0], argv[1], argv[2]);
    console.log(JSON.stringify(r, null, 2));
    console.error(summary(r));
    return EXIT_CODES[r.verdict] ?? 1;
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
  process.exit(await main(process.argv.slice(2)));
}
