#!/usr/bin/env node
// Proves layers/6-proof/test-sensitivity.mjs on synthetic fixture repos built in /tmp:
// a PR whose tests check the change must PASS, a PR whose tests ignore the change must FAIL,
// and mutants of the gate itself (revert disabled, threshold lowered to 0, PASS turned into FAIL)
// must be caught. Exit 0 only if every expectation holds.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { symlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";

const gate = resolve(dirname(fileURLToPath(import.meta.url)), "test-sensitivity.mjs");
const root = mkdtempSync(join(tmpdir(), "sf-prove-sensitivity-"));
let failures = 0;

function sh(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(cmd + " " + args.join(" ") + " failed: " + (r.stdout ?? "") + (r.stderr ?? ""));
  return r.stdout;
}

function write(dir, files) {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
}

function commit(dir, msg) {
  sh("git", ["add", "-A"], dir);
  sh("git", ["-c", "user.name=prove", "-c", "user.email=prove@localhost", "commit", "-q", "-m", msg], dir);
}

const PKG = JSON.stringify({ name: "fixture", private: true, type: "module", scripts: { test: "node --test" } }, null, 2) + "\n";

const BASE_SRC = "export function clamp(n) {\n  if (n < 0) return 0;\n  return n;\n}\n";
const BASE_TEST = 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { clamp } from "./clamp.js";\n\ntest("negative becomes zero", () => {\n  assert.equal(clamp(-3), 0);\n});\n\ntest("small value stays", () => {\n  assert.equal(clamp(4), 4);\n});\n';

// Good PR: adds an upper bound and a test that checks it.
const GOOD_SRC = "export function clamp(n) {\n  if (n < 0) return 0;\n  if (n > 10) return 10;\n  return n;\n}\n";
const GOOD_TEST = BASE_TEST + '\ntest("large value becomes ten", () => {\n  assert.equal(clamp(42), 10);\n});\n';

// Insensitive PR: same upper bound, tests never look above 10.
const WEAK_SRC = GOOD_SRC;
const WEAK_TEST = BASE_TEST;

// Partly sensitive PR: the tested upper bound plus an untested offset on another changed line.
const PARTIAL_BASE_SRC = "export function clamp(n) {\n  if (n < 0) return 0;\n  return n;\n}\n\nexport function offset(n) {\n  return n + 1;\n}\n";
const PARTIAL_SRC = "export function clamp(n) {\n  if (n < 0) return 0;\n  if (n > 10) return 10;\n  return n;\n}\n\nexport function offset(n) {\n  return n + 2;\n}\n";

function fixture(name, baseSrc, headSrc, headTest) {
  const dir = join(root, name);
  mkdirSync(dir);
  sh("git", ["init", "-q", "-b", "base"], dir);
  write(dir, { "package.json": PKG, "src/clamp.js": baseSrc, "src/clamp.test.js": BASE_TEST });
  commit(dir, "base");
  sh("git", ["checkout", "-q", "-b", "pr"], dir);
  write(dir, { "src/clamp.js": headSrc, "src/clamp.test.js": headTest });
  commit(dir, "pr");
  return dir;
}

function runGate(script, repo) {
  const r = spawnSync(process.execPath, [script, repo, "pr", "base"], { encoding: "utf8" });
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {}
  return { code: r.status, json, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

function expect(label, ok, detail) {
  console.log((ok ? "  OK   " : "  BAD  ") + label + (ok ? "" : "\n" + detail.replace(/^/gm, "    ")));
  if (!ok) failures++;
}

function checkGood(script) {
  const r = runGate(script, good);
  return { ok: r.code === 0 && r.json?.verdict === "PASS" && r.json?.revertFailed === true, r };
}

function checkWeak(script) {
  const r = runGate(script, weak);
  return { ok: r.code === 1 && r.json?.verdict === "FAIL" && r.json?.revertFailed === false, r };
}

function checkPartial(script) {
  const r = runGate(script, partial);
  return { ok: r.code === 1 && r.json?.verdict === "FAIL" && r.json?.revertFailed === true && r.json?.score < 80, r };
}

const MUTANTS = [
  {
    name: "revert-disabled",
    apply: (s) => s.replace("revertSources(dir, mergeBase, files);", "void files;"),
    caughtBy: (script) => !checkGood(script).ok,
  },
  {
    name: "threshold-lowered-to-0",
    apply: (s) => s.replace("export const SCORE_THRESHOLD = 80;", "export const SCORE_THRESHOLD = 0;"),
    caughtBy: (script) => !checkPartial(script).ok,
  },
  {
    name: "pass-treated-as-fail",
    apply: (s) => s.replace('if (result.revertFailed && counts.total > 0 && result.score >= SCORE_THRESHOLD) result.verdict = "PASS";', 'if (result.revertFailed && counts.total > 0 && result.score >= SCORE_THRESHOLD) result.verdict = "FAIL";'),
    caughtBy: (script) => !checkGood(script).ok,
  },
];

// Vitest fixture: a changed .css file next to the changed .ts file must not knock Stryker out.
function vitestFixture() {
  const dir = join(root, "vitest-css");
  mkdirSync(join(dir, "src"), { recursive: true });
  sh("git", ["init", "-q", "-b", "base"], dir);
  write(dir, {
    "package.json": JSON.stringify({ name: "fixture", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "latest" } }, null, 2) + "\n",
    "src/clamp.js": BASE_SRC,
    "src/a.css": ".a { color: red; }\n",
    "src/clamp.test.js": 'import { test, expect } from "vitest";\nimport { clamp } from "./clamp.js";\ntest("negative becomes zero", () => {\n  expect(clamp(-3)).toBe(0);\n});\n',
  });
  sh("npm", ["install", "--no-audit", "--no-fund"], dir);
  commit(dir, "base");
  sh("git", ["checkout", "-q", "-b", "pr"], dir);
  write(dir, {
    "src/clamp.js": GOOD_SRC,
    "src/a.css": ".a { color: blue; }\n",
    "src/clamp.test.js": 'import { test, expect } from "vitest";\nimport { clamp } from "./clamp.js";\ntest("negative becomes zero", () => {\n  expect(clamp(-3)).toBe(0);\n});\ntest("large value becomes ten", () => {\n  expect(clamp(42)).toBe(10);\n});\n',
  });
  commit(dir, "pr");
  return dir;
}

const good = fixture("good", BASE_SRC, GOOD_SRC, GOOD_TEST);
const weak = fixture("weak", BASE_SRC, WEAK_SRC, WEAK_TEST);
const partial = fixture("partial", PARTIAL_BASE_SRC, PARTIAL_SRC, GOOD_TEST);

try {
  console.log("== gate on fixtures ==");
  const g = checkGood(gate);
  expect("good PR passes (exit 0, revertFailed true)", g.ok, g.r.out + "exit " + g.r.code);
  const w = checkWeak(gate);
  expect("PR whose tests ignore the change fails as insensitive", w.ok, w.r.out + "exit " + w.r.code);
  const p = checkPartial(gate);
  expect("PR with an untested changed line fails on mutation score", p.ok, p.r.out + "exit " + p.r.code);
  const bad = spawnSync(process.execPath, [gate, good], { encoding: "utf8" });
  expect("missing arguments exit 2", bad.status === 2, "exit " + bad.status);
  const missing = spawnSync(process.execPath, [gate, join(root, "nope"), "pr", "base"], { encoding: "utf8" });
  expect("unknown repo exits 2", missing.status === 2, "exit " + missing.status);

  const v = runGate(gate, vitestFixture());
  expect("vitest PR with a changed .css file runs Stryker on the .js file only (mode stryker)", v.json?.mode === "stryker" && !v.json?.strykerError && v.json?.mutatedFiles?.join() === "src/clamp.js", v.out + "exit " + v.code);

  const link = join(root, "gate-link.mjs");
  symlinkSync(gate, link);
  const viaLink = spawnSync(process.execPath, [link, good, "pr", "base"], { encoding: "utf8" });
  expect("gate called through a symlink still runs (exit 0, JSON printed)", viaLink.status === 0 && viaLink.stdout.includes('"verdict"'), "exit " + viaLink.status + " stdout " + viaLink.stdout);

  const threshold = Number((readFileSync(gate, "utf8").match(/export const SCORE_THRESHOLD = (\d+);/) ?? [])[1]);
  expect("SCORE_THRESHOLD is at least 80", threshold >= 80, "threshold " + threshold);

  console.log("== mutants of the gate ==");
  const source = readFileSync(gate, "utf8");
  for (const m of MUTANTS) {
    const mutated = m.apply(source);
    if (mutated === source) {
      expect("mutant " + m.name + " applied", false, "pattern not found in gate source");
      continue;
    }
    const path = join(root, m.name + ".mjs");
    writeFileSync(path, mutated);
    const caught = m.caughtBy(path);
    console.log((caught ? "  CAUGHT   " : "  SURVIVED ") + m.name);
    if (!caught) failures++;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(failures === 0 ? "prove-test-sensitivity: ALL PASS" : "prove-test-sensitivity: FAIL (" + failures + ")");
process.exit(failures === 0 ? 0 : 1);
