import { spawnSync } from "node:child_process";

/**
 * Lander batch-of-N binary-split bisect (Lauren Tan Software Factory v2):
 * Tests up to batchSize changes together; on red, bisects to isolate the broken
 * change(s) and still lands the good ones without blocking the queue.
 */
export async function landBatch(items, testBatchFn, { batchSize = 3 } = {}) {
  const landed = [];
  const rejected = [];
  const trace = [];
  let testCalls = 0;

  async function processGroup(group) {
    if (group.length === 0) return;
    testCalls++;
    const ok = await testBatchFn(group);
    trace.push({ group: [...group], ok });
    if (ok) {
      landed.push(...group);
      return;
    }
    if (group.length === 1) {
      rejected.push(group[0]);
      return;
    }
    const mid = Math.ceil(group.length / 2);
    await processGroup(group.slice(0, mid));
    await processGroup(group.slice(mid));
  }

  for (let i = 0; i < items.length; i += batchSize) {
    await processGroup(items.slice(i, i + batchSize));
  }
  return { landed, rejected, testCalls, trace };
}

function git(repoRoot, args) {
  return spawnSync("git", ["-C", repoRoot, ...args], { encoding: "utf8" });
}

function gitMust(repoRoot, args) {
  const r = git(repoRoot, args);
  if (r.status !== 0) throw new Error("git " + args.join(" ") + " failed: " + (r.stderr || r.stdout));
  return (r.stdout || "").trim();
}

/**
 * Single-writer Lander over local git branches: merges batches onto a temporary staging
 * branch from baseBranch, runs verifyCmd, and fast-forwards baseBranch ONLY on green.
 */
export async function landGitBranches({ repoRoot, baseBranch = "main", branches = [], verifyCmd = "true", batchSize = 3 }) {
  const origBranch = gitMust(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const staging = "sf-lander-staging-" + process.pid;
  try {
    const result = await landBatch(
      branches,
      async (group) => {
        gitMust(repoRoot, ["checkout", "-B", staging, baseBranch]);
        for (const br of group) {
          const m = git(repoRoot, ["merge", "--no-ff", "--no-edit", br]);
          if (m.status !== 0) {
            git(repoRoot, ["merge", "--abort"]);
            return false;
          }
        }
        const check = spawnSync("sh", ["-c", verifyCmd], { cwd: repoRoot, encoding: "utf8" });
        if (check.status !== 0) return false;
        gitMust(repoRoot, ["checkout", baseBranch]);
        gitMust(repoRoot, ["merge", "--ff-only", staging]);
        return true;
      },
      { batchSize },
    );
    return result;
  } finally {
    git(repoRoot, ["checkout", origBranch]);
    git(repoRoot, ["branch", "-D", staging]);
  }
}
