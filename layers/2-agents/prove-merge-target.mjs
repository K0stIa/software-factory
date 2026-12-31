#!/usr/bin/env node
// Behavioral checks: `noodle worktree merge --into <target>` lands on the target branch
// without checking it out in the main clone or touching the main clone's HEAD and working
// tree, when the main clone is on another branch, on a detached HEAD, or dirty.
// Both driver paths (single worker and --forks winner) merge through this one noodle command.
// podman is faked on PATH (same fixture protocol as prove-forks.mjs) for the driver runs.
// Usage: node prove-merge-target.mjs [factory-root]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const here = path.dirname(self);
const factory = path.resolve(process.argv[2] || path.join(here, "../.."));
const forksFixture = path.join(here, "prove-forks.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-prove-merge-target-"));
const git = (cwd, ...a) => spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" });
const out = (cwd, ...a) => (git(cwd, ...a).stdout || "").trim();
let failures = 0;
let seq = 0;

function assert(cond, msg) { if (!cond) throw new Error(msg); }
function check(label, fn) {
  try { fn(); console.log("  PASS " + label); }
  catch (e) { failures++; console.log("  FAIL " + label + ": " + String(e.message).split("\n").slice(0, 6).join(" | ")); }
}

function newRepo(name, start) {
  const dir = path.join(tmp, (++seq) + "-" + name);
  for (const d of ["repo", "bin"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.copyFileSync(forksFixture, path.join(dir, "bin", "podman"));
  fs.chmodSync(path.join(dir, "bin", "podman"), 0o755);
  const repo = path.join(dir, "repo");
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "branch", "sf/target");
  if (start === "branch" || start === "dirty") git(repo, "checkout", "-q", "-b", "other");
  if (start === "detached") git(repo, "checkout", "-q", "--detach", "HEAD");
  if (start === "dirty") {
    fs.writeFileSync(path.join(repo, "base.txt"), "local edit\n");
    fs.writeFileSync(path.join(repo, "staged.txt"), "staged\n");
    git(repo, "add", "staged.txt");
  }
  fs.writeFileSync(path.join(dir, "scenario.json"), JSON.stringify({ forks: [{ ok: true, lines: 1 }] }));
  fs.writeFileSync(path.join(dir, "events.jsonl"), "");
  fs.writeFileSync(path.join(dir, "ticket.json"), JSON.stringify({
    id: "merge-target", outcome: "Write result.txt", constraints: ["minimal"],
    verify: ["grep -qx good result.txt"], budgetUsd: 0.5,
  }));
  return dir;
}

function snapshot(repo) {
  return {
    head: out(repo, "rev-parse", "HEAD"),
    branch: out(repo, "branch", "--show-current"),
    status: out(repo, "status", "--porcelain"),
    base: fs.readFileSync(path.join(repo, "base.txt"), "utf8"),
  };
}

function assertUntouched(repo, before, label) {
  const after = snapshot(repo);
  assert(after.head === before.head, label + ": main clone HEAD moved " + before.head + " -> " + after.head);
  assert(after.branch === before.branch, label + ": main clone branch '" + before.branch + "' -> '" + after.branch + "'");
  assert(after.status === before.status, label + ": main clone working tree changed:\n" + after.status + "\nwas:\n" + before.status);
  assert(after.base === before.base, label + ": main clone base.txt content changed");
}

const landed = (repo) => git(repo, "cat-file", "-e", "sf/target:result.txt").status === 0;

// Direct noodle CLI: create a worktree, commit a file, merge --into sf/target.
function cliMerge(start, root) {
  const dir = newRepo("cli-" + start, start);
  const repo = path.join(dir, "repo");
  const noodle = path.join(root, "bin", "noodle");
  const c = spawnSync(noodle, ["worktree", "create", "cli-wt"], { cwd: repo, encoding: "utf8" });
  assert(c.status === 0, "worktree create failed: " + (c.stderr || c.stdout));
  const wt = path.join(repo, ".worktrees", "cli-wt");
  fs.writeFileSync(path.join(wt, "result.txt"), "good\n");
  git(wt, "add", "-A");
  git(wt, "commit", "-q", "-m", "cli change");
  const before = snapshot(repo);
  const m = spawnSync(noodle, ["worktree", "merge", "cli-wt", "--into", "sf/target"], {
    cwd: repo, encoding: "utf8", env: { ...process.env, SF_GATE_CMD: "true" },
  });
  assert(m.status === 0, "merge exit " + m.status + ": " + ((m.stdout || "") + (m.stderr || "")).slice(-400));
  assert(landed(repo), "result.txt not on sf/target");
  assert(!fs.existsSync(wt), "worktree not cleaned up");
  assertUntouched(repo, before, "cli " + start);
}

// Driver path: noodle-run in a temp repo with --target-branch sf/target.
function driverMerge(start, forks, root) {
  const dir = newRepo((forks ? "forks-" : "single-") + start, start);
  const repo = path.join(dir, "repo");
  const before = snapshot(repo);
  const args = [path.join(root, "layers/2-agents/noodle-run.mjs"), "--mode", "run", "--repo", repo,
    "--ledger", path.join(dir, "ledger.jsonl"), "--budget-usd", "10", "--out", path.join(dir, "out"), "--apply",
    "--ticket", path.join(dir, "ticket.json"), "--target-branch", "sf/target"];
  if (forks) args.push("--forks", "2");
  const r = spawnSync(process.execPath, args, {
    cwd: root, encoding: "utf8", timeout: 180000,
    env: { ...process.env, PATH: path.join(dir, "bin") + path.delimiter + process.env.PATH, SF_FIXTURE: dir,
      SF_MAX_RUNS: "200", SF_BUDGET_USD: "10", SF_GATE_CMD: 'grep -qx good "$SF_WORKTREE_PATH/result.txt"' },
  });
  const output = (r.stdout || "") + (r.stderr || "");
  assert(r.status === 0, "driver exit " + r.status + ": " + output.slice(-600));
  assert(/NOODLE WORKTREE MERGED: .* -> sf\/target/.test(output), "no merge into sf/target: " + output.slice(-400));
  assert(landed(repo), "result.txt not on sf/target");
  assertUntouched(repo, before, (forks ? "forks " : "single ") + start);
}

const starts = [["branch", "non-target branch"], ["detached", "detached HEAD"], ["dirty", "dirty working tree"]];
const cases = [];
for (const [start, label] of starts) {
  cases.push(["noodle CLI: main clone on " + label + ", merge --into sf/target lands and main clone untouched", (root) => cliMerge(start, root)]);
  cases.push(["single path: main clone on " + label + ", merged into sf/target and main clone untouched", (root) => driverMerge(start, false, root)]);
  cases.push(["forks path: main clone on " + label + ", merged into sf/target and main clone untouched", (root) => driverMerge(start, true, root)]);
}

try {
  for (const [label, fn] of cases) check(label, () => fn(factory));

  // Mutant: restore the old requirement that the main clone has the target branch checked out.
  const name = "old-checkout-requirement";
  const root = path.join(tmp, "mutant-" + name);
  fs.mkdirSync(path.join(root, "layers"), { recursive: true });
  fs.cpSync(path.join(factory, "layers/2-agents"), path.join(root, "layers/2-agents"), { recursive: true });
  fs.cpSync(path.join(factory, "noodle"), path.join(root, "noodle"), { recursive: true });
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  const src = path.join(root, "noodle/worktree/commands_merge.go");
  const text = fs.readFileSync(src, "utf8");
  const needle = "\tinRoot := branch == base && a.assertRootClean() == nil\n";
  assert(text.split(needle).length === 2, "mutant needle not found exactly once");
  fs.writeFileSync(src, text.replace(needle,
    "\tif branch != base {\n\t\treturn fmt.Errorf(\"not on %s branch (on '%s'). Run: git checkout %s\", base, branch, base)\n\t}\n\tif err := a.assertRootClean(); err != nil {\n\t\treturn err\n\t}\n\tinRoot := true\n"));
  const goBin = spawnSync("go", ["version"]).status === 0 ? "go" : path.join(os.homedir(), ".local/go/bin/go");
  const b = spawnSync(goBin, ["build", "-o", path.join(root, "bin", "noodle"), "."], { cwd: path.join(root, "noodle"), encoding: "utf8" });
  assert(b.status === 0, "mutant build failed: " + (b.stderr || b.stdout));
  // Control: the unmutated copy must pass every case, so a mutant failure is caused by the mutation.
  const control = path.join(tmp, "control");
  fs.mkdirSync(path.join(control, "layers"), { recursive: true });
  fs.cpSync(path.join(factory, "layers/2-agents"), path.join(control, "layers/2-agents"), { recursive: true });
  fs.mkdirSync(path.join(control, "bin"), { recursive: true });
  fs.cpSync(path.join(factory, "noodle"), path.join(control, "noodle"), { recursive: true });
  const cb = spawnSync(goBin, ["build", "-o", path.join(control, "bin", "noodle"), "."], { cwd: path.join(control, "noodle"), encoding: "utf8" });
  assert(cb.status === 0, "control build failed: " + (cb.stderr || cb.stdout));
  let controlOk = true;
  for (const [label, fn] of cases) {
    try { fn(control); } catch (e) { controlOk = false; failures++; console.log("  FAIL control copy: " + label + ": " + String(e.message).split("\n")[0]); }
  }
  if (controlOk) console.log("  PASS control: unmutated copy passes all " + cases.length + " checks");
  // A case counts as caught only when it fails with the old refusal "not on sf/target branch".
  const caughtBy = [];
  for (const [label, fn] of cases) {
    try { fn(root); console.log("  NOTE mutant passed: " + label); } catch (e) {
      const msg = String(e.message);
      if (msg.includes("not on sf/target branch")) caughtBy.push(label.split(":")[0] + ":" + label.split(":")[1].split(",")[0]);
      else console.log("  NOTE mutant failed for another reason: " + label + " -> " + msg.split("\n")[0].slice(0, 160));
    }
  }
  if (caughtBy.length === cases.length && controlOk) console.log("  CAUGHT mutant " + name + ": " + caughtBy.join("; "));
  else { failures++; console.log("  SURVIVED mutant " + name + ": caught " + caughtBy.length + "/" + cases.length); }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
if (failures > 0) { console.log("prove-merge-target: FAIL"); process.exit(1); }
console.log("prove-merge-target: ALL CHECKS PASS, ALL MUTANTS CAUGHT");
