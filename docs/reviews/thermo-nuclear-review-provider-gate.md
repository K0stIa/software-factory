# Thermo-nuclear review: review provider and gate fixes

Reviewed `origin/main...3de26a9` (branch `fix/review-provider-and-gate`, PR #12) against the thermo-nuclear code quality review standard, plus the points named for this review: `noodle-run.mjs` growth, the behavior-change test rule, the empty-diff guard and the `baseSha` diff under `--forks` and `--branch-prefix`, review-provider defaults, and duplicated default models.

## Fixed in this review

| Severity | Where | Problem | Fix |
|---|---|---|---|
| high | layers/2-agents/noodle-gate.mjs:98 | The review diff was `git diff <baseSha> HEAD`. The driver stages the worker's files with `git add -A` and then commits, but ignores the commit's exit status. If that commit does not land, the staged change is invisible: the reviewer sees an empty diff. The single-ticket commit also relied on the host git identity, unlike the fork commit, which passes `-c user.name=sf-factory`. | 09d44ed uses `git diff --cached <baseSha>`, which equals `baseSha..HEAD` after a successful commit and also shows staged changes. The single-ticket commit now passes the same identity as forks. prove-2 asserts a staged, uncommitted change appears in `worker.diff`; reverting to `baseSha HEAD` fails that assertion. |
| high | layers/2-agents/noodle-run.mjs:684 | `--forks` > 1 skipped the empty-diff guard, did not tell fork workers to edit `/work` without git, and called `runGates` without `baseSha` or the ticket outcome. An empty fork could pass the deterministic gates, and ranking prefers the smallest net diff, so it would be reviewed first. | e04cb0c marks a live fork with an empty diff as failed (`GATE [FAIL] empty-diff <fork>`), gives fork workers the same two instructions as the single worker, and passes `baseSha`, `ticketOutcome` and `ticketConstraints` to the fork gates. prove-2 asserts the fork guard exists. |

## Follow-ups (not blocking)

| Severity | Where | Problem |
|---|---|---|
| medium | layers/2-agents/review.mjs:48, :73 | The behavior-change rule lets a worker update an old test, and still tells the reviewer to block weakened, skipped or contradicting assertions. The protection is prompt text judged by the reviewer model, not a mechanical check, so a reviewer can still miss a weakened assertion. prove-2 now asserts both sentences stay in the default and pass prompts. A mechanical check (for example, counting removed assertions) is a follow-up. |
| medium | layers/2-agents/noodle-run.mjs | 1240 lines on main, 1276 on this head. Already over 1000 before this PR; the growth is prompt strings and small guards, not new control-flow layers. No extraction in this PR. |
| low | layers/2-agents/noodle-run.mjs:166 | The Claude review default `claude-sonnet-5-5` is repeated here because `PROVIDER_MODELS` has no `claude` entry; the same default lives in `REVIEW_LEAD_MODELS` in noodle-gate.mjs:73. The values agree today. |
| low | layers/2-agents/noodle-run.mjs:167 | `--review-model` without `--review-provider` sets the model but keeps the review CLI chosen by `--provider`, so a Claude model name can be sent to Codex. The run then fails at dispatch rather than silently reviewing with the wrong model. |

## Checked and sound

- Review-provider defaults: with neither flag, review follows `--provider` as before. `--review-provider claude` selects `claude-sonnet-5-5`, the same default the gate uses for Claude. An unknown value is refused. `--review-provider` does not turn review on by itself; `--review` is still required.
- `--branch-prefix`: `wtBaseSha` is the ticket worktree HEAD right after `worktree create`, which starts from `--target-branch` or the current HEAD. The prefix only names the branch that later receives the verified commit, so the diff base does not depend on it.
- `--forks`: `forkDiff` already used `git diff --cached <baseSha>`. After e04cb0c the fork gates use the same base.
