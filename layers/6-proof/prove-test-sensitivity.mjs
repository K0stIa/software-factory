#!/usr/bin/env node
// Proves layers/6-proof/test-sensitivity.mjs on synthetic fixture repos built in the temp directory:
// a PR whose tests check the change must PASS, a PR whose tests ignore the change must FAIL,
// and mutants of the gate itself (revert disabled, threshold lowered to 0, PASS turned into FAIL)
// must be caught. Also covers fallback (INCONCLUSIVE), test-only and comment-only PRs,
// temporary directory selection and cleanup after SIGINT/SIGTERM. Exit 0 only if every expectation holds.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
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
  return { ok: r.code === 3 && r.json?.verdict === "INCONCLUSIVE" && r.json?.mode === "fallback" && r.json?.revertFailed === true, r };
}

function checkStrykerGood(script) {
  const r = runGate(script, vitest);
  return {
    ok: r.code === 0 && r.json?.verdict === "PASS" && r.json?.revertFailed === true &&
      r.json?.mode === "stryker" && !r.json?.strykerError && r.json?.mutatedFiles?.join() === "src/clamp.js",
    r,
  };
}

function checkComments(script) {
  const r = runGate(script, comments);
  return {
    ok: r.code === 4 && r.json?.verdict === "NO_CODE_CHANGE" && r.json?.changeKind === "comment-only" &&
      r.json?.mode === null && r.json?.revertSkipped === true && r.json?.total === 0,
    r,
  };
}

function checkStringChange(script) {
  const r = runGate(script, stringChange);
  return { ok: r.json?.changeKind === "code" && r.json?.verdict === "FAIL" && r.code === 1, r };
}

function checkJsxSpace(script) {
  const r = runGate(script, jsxSpace);
  return { ok: r.json?.changeKind === "code" && r.json?.verdict === "FAIL" && r.code === 1, r };
}

function checkTestOnly(script) {
  const r = runGate(script, testOnly);
  return {
    ok: r.code === 3 && r.json?.verdict === "INCONCLUSIVE" && r.json?.score >= 80 && r.json?.changeKind === "test-only" &&
      r.json?.revertSkipped === true && r.json?.revertFailed === false && r.json?.mode === "stryker" &&
      r.json?.mutatedFiles?.join() === "src/clamp.js",
    r,
  };
}

function checkTestOnlyWithOtherFiles(script) {
  const r = runGate(script, testOnlyWithOtherFiles);
  return {
    ok: r.code === 3 && r.json?.verdict === "INCONCLUSIVE" && r.json?.changeKind === "test-only" &&
      r.json?.mode === "stryker" && r.json?.total > 0 && r.json?.mutatedFiles?.join() === "src/clamp.js",
    r,
  };
}

function checkNothingToMeasure(script) {
  const r = runGate(script, nothingToMeasure);
  return {
    ok: r.code === 0 && r.json?.verdict === "PASS" && r.json?.changeKind === "no-production-or-test-change" &&
      r.json?.total === 0 && r.json?.revertSkipped === true,
    r,
  };
}

const visual = (r) => r.json?.changeKind === "no-js" && r.json?.mode === "visual-revert";
const checkVisual = (script) => {
  const r = runGate(script, visualGood);
  return { ok: r.code === 0 && r.json?.verdict === "PASS" && visual(r) && r.json?.revertFailed === true, r };
};
const checkVisualBlind = (script) => {
  const r = runGate(script, visualBlind);
  return { ok: r.code === 1 && r.json?.verdict === "FAIL" && visual(r) && r.json?.revertFailed === false, r };
};
const checkVisualMissing = (script) => {
  const r = runGate(script, visualMissing);
  return { ok: r.code === 1 && r.json?.verdict === "FAIL" && r.json?.changeKind === "no-js" && r.out.includes("no test:sensitivity-visual script"), r };
};

const verdictCheck = (fixture, ok) => (script) => {
  const r = runGate(script, fixture());
  return { ok: ok(r), r };
};
const checkStyleWeakTests = verdictCheck(() => styleWeakTests, (r) => r.code === 1 && r.json?.verdict === "FAIL" && r.json?.changeKind === "no-js" && r.json?.mode === "stryker" && r.json?.score < 80);
const checkStyleGoodTests = verdictCheck(() => styleGoodTests, (r) => r.code === 3 && r.json?.verdict === "INCONCLUSIVE" && r.json?.changeKind === "no-js" && r.json?.mode === "stryker" && r.json?.score >= 80);
const checkStoriesOnly = verdictCheck(() => storiesOnly, (r) => r.code === 3 && r.json?.verdict === "INCONCLUSIVE" && r.out.includes("do not run the changed stories"));
const checkNoImport = verdictCheck(() => noImport, (r) => r.code === 3 && r.json?.verdict === "INCONCLUSIVE" && r.out.includes("import no JS/TS production files"));
const checkStyleSpace = verdictCheck(() => styleSpace, (r) => r.code === 1 && r.json?.changeKind === "no-js" && r.out.includes("fails on the PR head itself"));
const checkCommentWithTests = verdictCheck(() => commentWithTests, (r) => r.code === 1 && r.json?.changeKind === "test-only" && r.json?.mode === "stryker" && r.json?.score < 80);
const checkGuttedTest = verdictCheck(() => guttedTest, (r) => r.code === 1 && r.json?.changeKind === "test-only" && r.json?.mode === "stryker" && r.json?.score < 80);
const checkNotesWithTests = verdictCheck(() => notesWithTests, (r) => r.code === 1 && r.out.includes("has no test:sensitivity-visual script"));
const checkStyleWithStory = verdictCheck(() => styleWithStory, (r) => r.code === 3 && r.json?.mode === "visual-revert" && r.json?.caught === 1 && r.json?.total === 1 && r.out.includes("do not run the changed stories"));
const checkCommentDisables = verdictCheck(() => commentDisables, (r) => r.code === 1 && r.json?.changeKind === "test-only" && r.json?.mode === "stryker" && r.json?.total === 4 && r.json?.score < 80);
const checkStoryBesideTest = verdictCheck(() => storyBesideTest, (r) => r.code === 3 && r.json?.mode === "stryker" && r.json?.unmeasuredTests?.join() === "src/unused.stories.js" && r.out.includes("not measured"));
const checkStyleMidComment = verdictCheck(() => styleMidComment, (r) => r.code === 1 && r.json?.changeKind === "no-js" && r.out.includes("fails on the PR head itself"));
const checkStyleComment = verdictCheck(() => styleComment, (r) => r.code === 4 && r.json?.verdict === "NO_CODE_CHANGE" && r.json?.changeKind === "comment-only");

function checkVersionTestOnly(script) {
  const r = runGate(script, versionTestOnly);
  const reason = "test-only: the target's connection to the ticket isn't checked, a human decides";
  return {
    ok: r.code === 3 && r.json?.verdict === "INCONCLUSIVE" && r.json?.changeKind === "test-only" &&
      r.json?.mode === "stryker" && r.json?.score >= 80 && r.json?.total > 0 &&
      r.json?.mutatedFiles?.join() === "src/version.js" && r.json?.reasons?.includes(reason),
    r,
  };
}

function checkWeakTestOnly(script) {
  const r = runGate(script, weakTestOnly);
  return {
    ok: r.code === 1 && r.json?.verdict === "FAIL" && r.json?.changeKind === "test-only" &&
      r.json?.mode === "stryker" && r.json?.score < 80,
    r,
  };
}

function checkTempProbe(script) {
  const marker = join(root, "temp-location-" + Math.random().toString(16).slice(2));
  const preload = join(root, "noexec-preload.mjs");
  writeFileSync(preload, [
    'import childProcess from "node:child_process";',
    'import { syncBuiltinESMExports } from "node:module";',
    "const original = childProcess.spawnSync;",
    "childProcess.spawnSync = function (cmd, ...args) {",
    '  if (typeof cmd === "string" && cmd.startsWith("/dev/shm/")) return { status: null, error: new Error("EACCES") };',
    "  return original.call(this, cmd, ...args);",
    "};",
    "syncBuiltinESMExports();",
    "",
  ].join("\n"));
  const fallbackTmp = join(root, "fallback-tmp");
  mkdirSync(fallbackTmp, { recursive: true });
  const env = { ...process.env, SF_PROVE_MARKER: marker, TMPDIR: fallbackTmp, NODE_OPTIONS: "--import=" + pathToFileURL(preload).href };
  delete env.SF_SENSITIVITY_TMP;
  const r = spawnSync(process.execPath, [script, recording, "pr", "base"], { encoding: "utf8", env });
  const location = existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")).tmp : "";
  return {
    ok: r.status === 1 && location.startsWith(fallbackTmp + "/") && readdirSync(fallbackTmp).length === 0,
    out: (r.stdout ?? "") + (r.stderr ?? "") + "exit " + r.status + " temp " + location,
  };
}

async function checkSignal(script, signal = "SIGINT") {
  const temp = mkdtempSync(join(root, "signal-tmp-"));
  const marker = temp + ".json";
  const child = spawn(process.execPath, [script, sleeping, "pr", "base"], {
    env: { ...process.env, SF_SENSITIVITY_TMP: temp, SF_PROVE_MARKER: marker },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const exited = new Promise((done) => child.on("close", (code, sig) => done({ code, sig })));
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  let info = null;
  try {
    const deadline = Date.now() + 15000;
    while (!existsSync(marker) && Date.now() < deadline && child.exitCode === null) await sleep(50);
    if (existsSync(marker)) info = JSON.parse(readFileSync(marker, "utf8"));
    if (!info) return { ok: false, out: "gate did not reach the fixture test\n" + out };
    const existed = existsSync(info.tmp);
    child.kill(signal);
    const end = await Promise.race([exited, sleep(5000).then(() => null)]);
    let childAlive = true;
    try {
      process.kill(info.pid, 0);
    } catch {
      childAlive = false;
    }
    const expected = signal === "SIGINT" ? 130 : 143;
    return {
      ok: existed && end?.code === expected && readdirSync(temp).length === 0 && !childAlive,
      out: out + JSON.stringify({ info, existed, end, remaining: readdirSync(temp), childAlive }),
    };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (info) {
      try {
        process.kill(info.pid, "SIGKILL");
      } catch {}
    }
  }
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
    apply: (s) => s.replace('if (result.mode === "stryker") result.verdict = "PASS";', 'if (result.mode === "stryker") result.verdict = "FAIL";'),
    caughtBy: (script) => !checkStrykerGood(script).ok,
  },
  {
    name: "fallback-to-pass",
    apply: (s) => s.replace('result.verdict = "INCONCLUSIVE";\n      result.reasons.push("fallback', 'result.verdict = "PASS";\n      result.reasons.push("fallback'),
    caughtBy: (script) => !checkGood(script).ok,
  },
  {
    name: "comment-only-disabled",
    apply: (s) => s.replace("if (unchanged && tests.length === 0) {", "if (false) {"),
    caughtBy: (script) => !checkComments(script).ok,
  },
  {
    name: "every-change-is-comment-only",
    apply: (s) => s.replace("return astText(a) === astText(b);", "return true;"),
    caughtBy: (script) => !checkStringChange(script).ok,
  },
  {
    name: "jsx-space-ignored",
    apply: (s) => s.replace("function jsxWhitespaceIgnored(text) {", "function jsxWhitespaceIgnored(text) {\n  return !text.trim();"),
    caughtBy: (script) => !checkJsxSpace(script).ok,
  },
  {
    name: "test-only-disabled",
    apply: (s) => s.replace("const testOnly = files.length === 0 &&", "const testOnly = false && files.length === 0 &&"),
    caughtBy: (script) => !checkTestOnly(script).ok,
  },
  {
    name: "other-files-leave-test-only",
    apply: (s) => s.replace("const testOnly = files.length === 0 && tests.length > 0;", "const testOnly = files.length === 0 && tests.length > 0 && all.every(isTest);"),
    caughtBy: (script) => !checkTestOnlyWithOtherFiles(script).ok,
  },
  {
    name: "nothing-to-measure-fails",
    apply: (s) => s.replace('    result.score = 100;\n    result.verdict = "PASS";\n', ""),
    caughtBy: (script) => !checkNothingToMeasure(script).ok,
  },
  {
    name: "visual-revert-not-required",
    apply: (s) => s.replace('result.revertFailed = (await runTests(dir, [VISUAL_SCRIPT])) === "fail";', "result.revertFailed = true;"),
    caughtBy: (script) => !checkVisualBlind(script).ok,
  },
  {
    name: "visual-revert-disabled",
    apply: (s) => s.replace("revertSources(dir, mergeBase, styles);", "void styles;"),
    caughtBy: (script) => !checkVisual(script).ok,
  },
  {
    name: "visual-script-optional",
    apply: (s) => s.replace("if (!scripts[VISUAL_SCRIPT]) {", 'if (!scripts[VISUAL_SCRIPT]) {\n    result.verdict = "PASS";'),
    caughtBy: (script) => !checkVisualMissing(script).ok,
  },
  {
    name: "style-change-hides-changed-tests",
    apply: (s) => s.replace('if (result.verdict !== "PASS" || tests.length === 0) return result;', "return result;"),
    caughtBy: (script) => !checkStyleWeakTests(script).ok,
  },
  {
    name: "stories-measured-as-unit-tests",
    apply: (s) => s.replace("const unitTests = tests.filter((f) => !STORY_FILE.test(f));", "const unitTests = tests;"),
    caughtBy: (script) => !checkStoriesOnly(script).ok,
  },
  {
    name: "unmeasurable-tests-fail",
    apply: (s) => s.replace('    result.verdict = "INCONCLUSIVE";\n    result.reasons.push(unitTests.length === 0', "    result.reasons.push(unitTests.length === 0"),
    caughtBy: (script) => !checkNoImport(script).ok,
  },
  {
    name: "style-comments-count-as-a-change",
    apply: (s) => s.replace("/\\.css$/i.test(f) ? await sameStyle(dir, mergeBase, f) :", "/\\.css$/i.test(f) ? false :"),
    caughtBy: (script) => !checkStyleComment(script).ok,
  },
  {
    name: "style-spaces-carry-no-meaning",
    apply: (s) => s.replace('.map((line) => line.replace(/(\\s|\\/\\*\\*\\/)+$/, ""))', '.map((line) => line.replace(/(\\s|\\/\\*\\*\\/)+/g, ""))'),
    caughtBy: (script) => !checkStyleSpace(script).ok,
  },
  {
    name: "comments-hide-changed-tests",
    apply: (s) => s.replace("if (unchanged && tests.length === 0) {", "if (unchanged) {"),
    caughtBy: (script) => !checkCommentWithTests(script).ok,
  },
  {
    name: "imports-at-the-merge-base-ignored",
    apply: (s) => s.replace("if (await existsAt(dir, mergeBase, file)) texts.push(", "if (false) texts.push("),
    caughtBy: (script) => !checkGuttedTest(script).ok,
  },
  {
    name: "no-checked-file-counts-as-unchanged",
    apply: (s) => s.replace("let unchanged = !testOnly && others.length > 0;", "let unchanged = !testOnly;"),
    caughtBy: (script) => !checkNotesWithTests(script).ok,
  },
  {
    name: "visual-result-lost-with-stories",
    apply: (s) => s.replace('so no mutants can be produced; a human decides");\n    return result;', 'so no mutants can be produced; a human decides");\n    result.caught = 0;\n    return result;'),
    caughtBy: (script) => !checkStyleWithStory(script).ok,
  },
  {
    name: "comments-of-the-pr-stay-while-tests-are-measured",
    apply: (s) => s.replace("    await revertSources(dir, mergeBase, result.changedSources.filter(isMutable));\n    result.reasons.push(\"production code is unchanged", "    result.reasons.push(\"production code is unchanged"),
    caughtBy: (script) => !checkCommentDisables(script).ok,
  },
  {
    name: "unmeasured-tests-not-named",
    apply: (s) => s.replace("if (unmeasured.length > 0) result.unmeasuredTests = unmeasured;", ""),
    caughtBy: (script) => !checkStoryBesideTest(script).ok,
  },
  {
    name: "style-comment-leaves-no-mark",
    apply: (s) => s.replace('.replace(/\\/\\*[\\s\\S]*?\\*\\//g, "/**/")', '.replace(/\\/\\*[\\s\\S]*?\\*\\//g, "")'),
    caughtBy: (script) => !checkStyleMidComment(script).ok,
  },
  {
    name: "every-style-change-is-comment-only",
    apply: (s) => s.replace("return before !== null && before === bareStyle(", "return before !== null || before === bareStyle("),
    caughtBy: (script) => !checkVisual(script).ok,
  },
  {
    name: "test-only-gives-pass",
    apply: (s) => s.replace('if (result.verdict === "PASS") result.verdict = "INCONCLUSIVE";', 'if (result.verdict === "PASS") result.verdict = "PASS";'),
    caughtBy: (script) => !checkVersionTestOnly(script).ok,
  },
  {
    name: "signal-cleanup-disabled",
    apply: (s) => s.replace("process.on(signal, onSignal);", "void signal;"),
    caughtBy: async (script) => {
      const r = await checkSignal(script, "SIGINT");
      return !r.ok;
    },
  },
  {
    name: "broad-disable-check-disabled",
    apply: (s) => s.replace("if (broad.length > 0) {", "if (false && broad.length > 0) {"),
    caughtBy: (script) => !broadReason(runGate(script, disableAll)),
  },
  {
    name: "temp-exec-check-disabled",
    apply: (s) => s.replace('return spawnSync(script, [], { stdio: "ignore", timeout: 5000 }).status === 0;', "return true;"),
    caughtBy: (script) => !checkTempProbe(script).ok,
  },
];

// Vitest fixture: a changed .css file next to the changed .ts file must not knock Stryker out.
const SUM_TEST = (path) =>
  'import { test, expect } from "vitest";\nimport { clamp } from "' + path + '";\n' +
  'test("adds values", () => {\n  expect(clamp(2, 3)).toBe(5);\n  expect(clamp(-1, 1)).toBe(0);\n});\n';

function vitestFixture() {
  const dir = join(root, "vitest-css");
  mkdirSync(join(dir, "src"), { recursive: true });
  sh("git", ["init", "-q", "-b", "base"], dir);
  write(dir, {
    "package.json": JSON.stringify({ name: "fixture", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "latest" } }, null, 2) + "\n",
    ".gitignore": "node_modules/\n",
    "src/clamp.js": "export const clamp = (a, b) => a;\n",
    "src/a.css": ".a { color: red; }\n",
    "src/clamp.test.js": 'import { test, expect } from "vitest";\nimport { clamp } from "./clamp.js";\ntest("defined", () => {\n  expect(clamp(2, 3)).toBe(2);\n});\n',
  });
  sh("npm", ["install", "--no-audit", "--no-fund"], dir);
  commit(dir, "base");
  sh("git", ["checkout", "-q", "-b", "pr"], dir);
  write(dir, {
    "src/clamp.js": SUM_SRC,
    "src/a.css": ".a { color: blue; }\n",
    "src/clamp.test.js": SUM_TEST("./clamp.js"),
  });
  commit(dir, "pr");
  return dir;
}
const SUM_SRC = "export const clamp = (a, b) => a + b;\n";

function derive(baseDir, name, baseFiles, headFiles) {
  const dir = join(root, name);
  sh("git", ["clone", "-q", "--no-hardlinks", baseDir, dir], root);
  sh("git", ["checkout", "-q", "-B", "base", "origin/base"], dir);
  if (Object.keys(baseFiles).length) {
    write(dir, baseFiles);
    commit(dir, "extend base");
  }
  sh("git", ["checkout", "-q", "-B", "pr"], dir);
  write(dir, headFiles);
  commit(dir, "pr");
  return dir;
}

const VTEST = SUM_TEST;

function recordingFixture(name, sleep) {
  const script = [
    'import { writeFileSync } from "node:fs";',
    "writeFileSync(process.env.SF_PROVE_MARKER, JSON.stringify({ tmp: process.env.TMPDIR, pid: process.pid }));",
    sleep ? "setInterval(() => {}, 1000);" : "",
    "",
  ].join("\n");
  const dir = fixture(name, BASE_SRC, GOOD_SRC, GOOD_TEST);
  sh("git", ["checkout", "-q", "-B", "base", "base"], dir);
  write(dir, {
    "package.json": JSON.stringify({ name: "fixture", private: true, type: "module", scripts: { test: "node record.mjs" } }) + "\n",
    "record.mjs": script,
  });
  commit(dir, "record temp directory");
  sh("git", ["checkout", "-q", "-B", "pr"], dir);
  write(dir, { "src/clamp.js": GOOD_SRC, "src/clamp.test.js": GOOD_TEST });
  commit(dir, "pr");
  return dir;
}

const good = fixture("good", BASE_SRC, GOOD_SRC, GOOD_TEST);
const weak = fixture("weak", BASE_SRC, WEAK_SRC, WEAK_TEST);
const partial = fixture("partial", PARTIAL_BASE_SRC, PARTIAL_SRC, GOOD_TEST);
const recording = recordingFixture("recording", false);
const sleeping = recordingFixture("sleeping", true);
let vitest, comments, stringChange, jsxSpace, testOnly, testOnlyWithOtherFiles, nothingToMeasure, visualGood, visualBlind, visualMissing, styleWeakTests, styleGoodTests, storiesOnly, noImport, styleComment, styleSpace, commentWithTests, commentDisables, storyBesideTest, styleMidComment, guttedTest, notesWithTests, styleWithStory, weakTestOnly, versionTestOnly, disableAll, broadReason;

try {
  console.log("== gate on fixtures ==");
  const g = checkGood(gate);
  expect("good PR without Stryker is INCONCLUSIVE (exit 3, revertFailed true)", g.ok, g.r.out + "exit " + g.r.code);
  const w = checkWeak(gate);
  expect("PR whose tests ignore the change fails as insensitive", w.ok, w.r.out + "exit " + w.r.code);
  const p = checkPartial(gate);
  expect("PR with an untested changed line fails on mutation score", p.ok, p.r.out + "exit " + p.r.code);
  const bad = spawnSync(process.execPath, [gate, good], { encoding: "utf8" });
  expect("missing arguments exit 2", bad.status === 2, "exit " + bad.status);
  const missing = spawnSync(process.execPath, [gate, join(root, "nope"), "pr", "base"], { encoding: "utf8" });
  expect("unknown repo exits 2", missing.status === 2, "exit " + missing.status);

  vitest = vitestFixture();
  const v = checkStrykerGood(gate);
  expect("vitest PR with a changed .css file passes with Stryker on the .js file only", v.ok, v.r.out + "exit " + v.r.code);

  const tsBase = '// old comment\nexport const label: string = "http://old";\nexport const re = /\\/\\/x/;\n';
  const tsxBase = 'import { label } from "./label.ts";\nexport const View = () => <div>// text {/* old */}{label}</div>;\n';
  const commentBase = { "server/label.ts": tsBase, "src/view.tsx": tsxBase };
  comments = derive(vitest, "comments", commentBase, {
    "server/label.ts": '/* new\n comment */\nexport const label: string = "http://old"; // inline\nexport const re = /\\/\\/x/;\n',
    "src/view.tsx": 'import { label } from "./label.ts";\nexport const View = () => <div>// text {/* new */}{label}</div>;\n',
  });
  const c = checkComments(gate);
  expect("comment-only TS and TSX PR is NO_CODE_CHANGE (exit 4)", c.ok, c.r.out + "exit " + c.r.code);

  stringChange = derive(vitest, "string-change", commentBase, {
    "server/label.ts": tsBase.replace("http://old", "http://new"),
  });
  const sc = checkStringChange(gate);
  expect("changing comment-like text inside a string is a code change", sc.ok, sc.r.out + "exit " + sc.r.code);

  const jsxBase = { "src/name.jsx": "export const Name = ({ first, last }) => <p>{first} {last}</p>;\n" };
  jsxSpace = derive(vitest, "jsx-space", jsxBase, {
    "src/name.jsx": "export const Name = ({ first, last }) => <p>{first}{last}</p>;\n",
  });
  const js = checkJsxSpace(gate);
  expect("removing a rendered JSX space between expressions is a code change", js.ok, js.r.out + "exit " + js.r.code);

  const onlyBase = {
    "src/clamp.js": SUM_SRC,
    "server/index.js": SUM_SRC,
    "src/unused.js": "export function unused(a, b) {\n  return a === b && a > 1 ? true : false;\n}\n",
    "src/clamp.test.js": VTEST("./clamp.js"),
  };
  testOnly = derive(vitest, "test-only", onlyBase, {
    "tests/clamp.test.js": VTEST("../src/clamp.js") + "// additional test coverage\n",
    "README.md": "tests\n",
  });
  const t = checkTestOnly(gate);
  expect("test-only PR skips revert and runs Stryker only on imported production files", t.ok, t.r.out + "exit " + t.r.code);

  versionTestOnly = derive(vitest, "version-test-only", {
    "src/version.js": 'export const VERSION = "1.0";\n',
  }, {
    "src/version.test.js": 'import { test, expect } from "vitest";\nimport { VERSION } from "./version.js";\ntest("version", () => {\n  expect(VERSION).toBe("1.0");\n});\n',
  });
  const vt = checkVersionTestOnly(gate);
  expect("test-only PR with a trivial VERSION test is INCONCLUSIVE (exit 3), not PASS", vt.ok, vt.r.out + "exit " + vt.r.code);

  weakTestOnly = derive(vitest, "weak-test-only", onlyBase, {
    "src/unused.test.js": 'import { test } from "vitest";\nimport { unused } from "./unused.js";\ntest("unused is defined", () => { void unused; });\n',
  });
  testOnlyWithOtherFiles = derive(vitest, "test-only-with-other-files", onlyBase, {
    "tests/clamp.test.js": VTEST("../src/clamp.js") + "// additional test coverage\n",
    "tools/check.mjs": "console.log(1);\n",
  });
  const to = checkTestOnlyWithOtherFiles(gate);
  expect("PR with tests and other files but no production file runs as test-only", to.ok, to.r.out + "exit " + to.r.code);

  nothingToMeasure = derive(vitest, "nothing-to-measure", onlyBase, {
    "tools/check.mjs": "console.log(1);\n",
    "README.md": "text\n",
  });
  const nm = checkNothingToMeasure(gate);
  expect("PR with no production file and no test passes with nothing to measure", nm.ok, nm.r.out + "exit " + nm.r.code);

  const withVisual = (check) => ({
    "package.json": JSON.stringify({ name: "fixture", private: true, type: "module", scripts: { "test:sensitivity-visual": check }, devDependencies: { vitest: "latest" } }, null, 2) + "\n",
    "src/look.css": "a { color: blue; }\n",
  });
  const red = { "src/look.css": "a { color: red; }\n" };
  visualGood = derive(vitest, "visual-good", withVisual("grep -q red src/look.css"), red);
  const vg = checkVisual(gate);
  expect("PR with only a .css change passes when the visual script fails on the revert, in a repo with no other test script", vg.ok, vg.r.out + "exit " + vg.r.code);
  visualBlind = derive(vitest, "visual-blind", withVisual("true"), red);
  const vb = checkVisualBlind(gate);
  expect("PR with only a .css change fails when the visual script ignores the revert", vb.ok, vb.r.out + "exit " + vb.r.code);
  visualMissing = derive(vitest, "visual-missing", { "src/look.css": "a { color: blue; }\n" }, red);
  const vm = checkVisualMissing(gate);
  expect("PR with only a .css change fails when the repo has no visual script", vm.ok, vm.r.out + "exit " + vm.r.code);

  const styled = { ...onlyBase, ...withVisual("grep -q red src/look.css") };
  styled["package.json"] = styled["package.json"].replace('"scripts": {', '"scripts": {\n    "test": "vitest run",');
  const weak = 'import { test } from "vitest";\nimport { unused } from "./unused.js";\ntest("unused is defined", () => { void unused; });\n';
  styleWeakTests = derive(vitest, "style-weak-tests", styled, { ...red, "src/unused.test.js": weak });
  const sw = checkStyleWeakTests(gate);
  expect("style change with weak changed tests fails on the tests", sw.ok, sw.r.out + "exit " + sw.r.code);
  styleGoodTests = derive(vitest, "style-good-tests", styled, { ...red, "tests/clamp.test.js": VTEST("../src/clamp.js") + "// additional test coverage\n" });
  const sg = checkStyleGoodTests(gate);
  expect("style change with strong changed tests is INCONCLUSIVE (exit 3)", sg.ok, sg.r.out + "exit " + sg.r.code);
  storiesOnly = derive(vitest, "stories-only", onlyBase, { "src/unused.stories.js": 'import { unused } from "./unused.js";\nexport const Story = () => unused(1, 1);\n' });
  const so = checkStoriesOnly(gate);
  expect("PR with only stories is INCONCLUSIVE (exit 3), not 0 mutants", so.ok, so.r.out + "exit " + so.r.code);
  noImport = derive(vitest, "no-import", onlyBase, { "tests/repo.test.js": 'import { test, expect } from "vitest";\ntest("repo", () => {\n  expect(1).toBe(1);\n});\n' });
  const ni = checkNoImport(gate);
  expect("changed test that imports no production file is INCONCLUSIVE (exit 3)", ni.ok, ni.r.out + "exit " + ni.r.code);
  styleComment = derive(vitest, "style-comment", withVisual("false"), { "src/look.css": "/* note */\n\na { color: blue; } /* more */\n" });
  styleSpace = derive(vitest, "style-space", { ...withVisual("false"), "src/look.css": ".p .c { color: blue; }\n" }, { "src/look.css": ".p.c { color: blue; }\n" });
  const ss = checkStyleSpace(gate);
  expect("style change of a space in a selector is a change, so the visual script runs", ss.ok, ss.r.out + "exit " + ss.r.code);
  const sc2 = checkStyleComment(gate);
  expect("style change of comments only is NO_CODE_CHANGE (exit 4)", sc2.ok, sc2.r.out + "exit " + sc2.r.code);

  const gutted = { "src/clamp.test.js": 'import { test } from "vitest";\ntest("nothing", () => {});\n' };
  commentWithTests = derive(vitest, "comment-with-tests", styled, { "src/look.css": "/* note */\na { color: blue; }\n", ...gutted });
  const cw = checkCommentWithTests(gate);
  expect("style comment with a gutted test fails on the test, not NO_CODE_CHANGE", cw.ok, cw.r.out + "exit " + cw.r.code);
  guttedTest = derive(vitest, "gutted-test", onlyBase, gutted);
  const gt = checkGuttedTest(gate);
  expect("test that lost its imports is measured on the files it imported at the merge base", gt.ok, gt.r.out + "exit " + gt.r.code);
  notesWithTests = derive(vitest, "notes-with-tests", onlyBase, { "src/notes.md": "notes\n", "tests/clamp.test.js": VTEST("../src/clamp.js") + "// additional test coverage\n" });
  const nw = checkNotesWithTests(gate);
  expect("a .md file in src/ with changed tests is not a comment-only change", nw.ok, nw.r.out + "exit " + nw.r.code);
  styleWithStory = derive(vitest, "style-with-story", withVisual("grep -q red src/look.css"), { ...red, "src/look.stories.js": "export const Look = 1;\n" });
  const sy = checkStyleWithStory(gate);
  expect("style change with a story keeps the visual result and is INCONCLUSIVE (exit 3), with no test script needed", sy.ok, sy.r.out + "exit " + sy.r.code);

  const two = "export function add(a, b) {\n  return a + b;\n}\nexport function sub(a, b) {\n  return a - b;\n}\n";
  const twoTest = (rest) => 'import { test, expect } from "vitest";\nimport { add, sub } from "./two.js";\ntest("two", () => {\n  expect(add(2, 3)).toBe(5);\n' + rest + "});\n";
  commentDisables = derive(vitest, "comment-disables", { "src/two.js": two, "src/two.test.js": twoTest("  expect(sub(5, 3)).toBe(2);\n") }, {
    "src/two.js": two.replace("export function sub", "// Stryker disable next-line BlockStatement: ok\nexport function sub").replace("  return a - b", "  // Stryker disable next-line ArithmeticOperator: ok\n  return a - b"),
    "src/two.test.js": twoTest("  void sub;\n"),
  });
  const cdis = checkCommentDisables(gate);
  expect("comments of the PR cannot switch mutants off while its tests are measured", cdis.ok, cdis.r.out + "exit " + cdis.r.code);
  storyBesideTest = derive(vitest, "story-beside-test", onlyBase, { "tests/clamp.test.js": VTEST("../src/clamp.js") + "// additional test coverage\n", "src/unused.stories.js": 'import { unused } from "./unused.js";\nexport const Story = () => unused(1, 1);\n' });
  const sb = checkStoryBesideTest(gate);
  expect("a changed story beside a measured test is named as not measured", sb.ok, sb.r.out + "exit " + sb.r.code);
  styleMidComment = derive(vitest, "style-mid-comment", { ...withVisual("false"), "src/look.css": "a { margin: 0/* x */5px; }\n" }, { "src/look.css": "a { margin: 05px; }\n" });
  const sm = checkStyleMidComment(gate);
  expect("a comment removed from the middle of a value is a change", sm.ok, sm.r.out + "exit " + sm.r.code);

  const wt = checkWeakTestOnly(gate);
  expect("test-only PR with weak tests fails below 80", wt.ok, wt.r.out + "exit " + wt.r.code);

  const tp = checkTempProbe(gate);
  expect("non-executable /dev/shm falls back to the OS temp directory", tp.ok, tp.out);

  const override = mkdtempSync(join(root, "override-"));
  const marker = join(root, "override.json");
  const ov = spawnSync(process.execPath, [gate, recording, "pr", "base"], {
    encoding: "utf8",
    env: { ...process.env, SF_SENSITIVITY_TMP: override, SF_PROVE_MARKER: marker },
  });
  const used = existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")).tmp : "";
  expect("SF_SENSITIVITY_TMP overrides the temp directory and is cleaned on exit",
    ov.status === 1 && used.startsWith(override + "/") && readdirSync(override).length === 0,
    (ov.stdout ?? "") + (ov.stderr ?? "") + "exit " + ov.status + " temp " + used);
  const badOverride = spawnSync(process.execPath, [gate, good, "pr", "base"], {
    encoding: "utf8",
    env: { ...process.env, SF_SENSITIVITY_TMP: join(root, "missing-temp") },
  });
  expect("invalid SF_SENSITIVITY_TMP exits 2", badOverride.status === 2, "exit " + badOverride.status);

  for (const signal of ["SIGINT", "SIGTERM"]) {
    const sig = await checkSignal(gate, signal);
    expect(signal + " removes the temp directory and stops child tests", sig.ok, sig.out);
  }

  const link = join(root, "gate-link.mjs");
  symlinkSync(gate, link);
  const viaLink = spawnSync(process.execPath, [link, good, "pr", "base"], { encoding: "utf8" });
  expect("gate called through a symlink still runs (exit 3, JSON printed)", viaLink.status === 3 && viaLink.stdout.includes('"verdict"'), "exit " + viaLink.status + " stdout " + viaLink.stdout);

  console.log("== broad Stryker disable ==");
  broadReason = (r) => r.code === 1 && r.json?.verdict === "FAIL" && r.out.includes("broad Stryker disable added by the PR");
  disableAll = derive(vitest, "disable-all", {}, {
    "src/clamp.js": "// Stryker disable all\n" + SUM_SRC,
    "src/clamp.test.js": SUM_TEST("./clamp.js"),
  });
  const da = runGate(gate, disableAll);
  expect("PR adding // Stryker disable all fails (exit 1) with a reason", broadReason(da), da.out + "exit " + da.code);

  const fileWide = derive(vitest, "file-wide-disable", {}, {
    "src/clamp.js": "// Stryker disable ArithmeticOperator: whole file\n" + SUM_SRC,
    "src/clamp.test.js": SUM_TEST("./clamp.js"),
  });
  const fw = runGate(gate, fileWide);
  expect("PR adding a file-wide // Stryker disable <mutator> fails (exit 1)", broadReason(fw), fw.out + "exit " + fw.code);

  const nextLineAll = derive(vitest, "next-line-all", {}, {
    "src/clamp.js": SUM_SRC.replace("a + b", "a + b /* Stryker disable next-line all */"),
    "src/clamp.test.js": SUM_TEST("./clamp.js"),
  });
  const nla = runGate(gate, nextLineAll);
  expect("PR adding /* Stryker disable next-line all */ fails (exit 1)", broadReason(nla), nla.out + "exit " + nla.code);

  const commentDisable = derive(vitest, "comment-only-disable", {}, {
    "src/clamp.js": "// Stryker disable all\nexport const clamp = (a, b) => a;\n",
  });
  const cd = runGate(gate, commentDisable);
  expect("comment-only PR that adds // Stryker disable all fails instead of NO_CODE_CHANGE", broadReason(cd), cd.out + "exit " + cd.code);

  const jsxDisable = derive(vitest, "jsx-disable", {
    "src/note.jsx": "export const Note = () => <p>Don't</p>;\n",
  }, {
    "src/note.jsx": "export const Note = () => <p>Don't</p>;\n// Stryker disable all\nexport const more = 1;\n",
  });
  const jd = runGate(gate, jsxDisable);
  expect("JSX apostrophe does not hide a new // Stryker disable all", broadReason(jd), jd.out + "exit " + jd.code);

  const multilineDisable = derive(vitest, "multiline-disable", {}, {
    "src/clamp.js": SUM_SRC + "/*\nStryker disable all\n*/\n",
    "src/clamp.test.js": SUM_TEST("./clamp.js"),
  });
  const md = runGate(gate, multilineDisable);
  expect("PR adding a block Stryker disable on the next line fails (exit 1)", broadReason(md), md.out + "exit " + md.code);

  const nextLineOne = derive(vitest, "next-line-one", {}, {
    "src/clamp.js": "// Stryker disable next-line ArithmeticOperator: reviewed equivalent\n" + SUM_SRC,
    "src/clamp.test.js": SUM_TEST("./clamp.js"),
  });
  const nlo = runGate(gate, nextLineOne);
  expect("PR adding // Stryker disable next-line <mutator>: <reason> still passes", nlo.code === 0 && nlo.json?.verdict === "PASS", nlo.out + "exit " + nlo.code);

  const oldDisable = derive(vitest, "old-disable", {
    "src/clamp.js": "// Stryker disable all\nexport const clamp = (a, b) => a;\n",
    "src/legacy.js": "/* Stryker disable all */\nexport const legacy = (a) => a;\n",
  }, {
    "src/clamp.js": "// Stryker disable all\n" + SUM_SRC,
    "src/clamp.test.js": SUM_TEST("./clamp.js"),
  });
  const od = runGate(gate, oldDisable);
  expect("broad disables already in the base and unchanged do not fail the PR", !od.out.includes("broad Stryker disable added by the PR") && od.code !== 2, od.out + "exit " + od.code);

  const threshold = Number((readFileSync(gate, "utf8").match(/export const SCORE_THRESHOLD = (\d+);/) ?? [])[1]);
  expect("SCORE_THRESHOLD is at least 80", threshold >= 80, "threshold " + threshold);

  console.log("== mutants of the gate ==");
  const source = readFileSync(gate, "utf8");
  const control = join(root, "control.mjs");
  writeFileSync(control, source);
  const controlRun = checkGood(control);
  expect("unmodified copy of the gate behaves like the original", controlRun.ok, controlRun.r.out);

  for (const m of MUTANTS) {
    const mutated = m.apply(source);
    if (mutated === source) {
      expect("mutant " + m.name + " applied", false, "pattern not found in gate source");
      continue;
    }
    const path = join(root, m.name + ".mjs");
    writeFileSync(path, mutated);
    const caught = await m.caughtBy(path);
    console.log((caught ? "  CAUGHT   " : "  SURVIVED ") + m.name);
    if (!caught) failures++;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(failures === 0 ? "prove-test-sensitivity: ALL PASS" : "prove-test-sensitivity: FAIL (" + failures + ")");
process.exit(failures === 0 ? 0 : 1);
