# Factory lessons

Lessons from the Software Factory pilot. Each lesson is: problem -> rule -> how it is checked.
"not checked yet" means no automated check exists for the rule today.

1. ARCH before the PR
   - Problem: the earlier review rule in K0stIa/kostia-fleet required an architect PASS only before merging, so a PR could be opened before the architect reviewed its branch head.
   - Rule: push the feature branch, get `ARCH <sha> PASS` on the branch head, and open the PR only after that. Later commits are re-reviewed on the new head (K0stIa/kostia-fleet commit d0ea6d7).
   - How it is checked: not checked yet.

2. Weak tests
   - Problem: in medcheck-web #25 (A8) the draft rule lived in a comment, and the test checked that comment text and ran the DELETE itself. `ARCH 0a2705c PASS` was withdrawn and reissued as FAIL. In medcheck-web #28 (A9) a grep for a comment was offered as evidence; mutants that moved or restored that comment survived.
   - Rule: evidence of behavior is only a test that runs the application code. Grep, comment text, or a test that repeats the step itself is not evidence. Cover the cases a weak test misses (several people, both comparison directions) and show that mutants fail.
   - How it is checked: `layers/6-proof/test-sensitivity.mjs` (mutation score, threshold 80%), run by `make prove-sensitivity` and `npm run test:sensitivity`. Property tests: not checked yet.

3. Stacked PRs and changed SHAs
   - Problem: medcheck-web #30 was auto-rebased after the PRs below it merged: head `e78565f` became `47f7c0b` with identical content (same blob `4b974d1`), so verdicts naming `e78565f` no longer named the head.
   - Rule: after the lower PR merges, update the upper PR by merging its base with a merge commit, not a rebase. A verdict counts only on the current head SHA.
   - How it is checked: `factory report` (`layers/6-proof/pr-report.mjs`, added in software-factory #33) marks verdicts on other SHAs as STALE; `layers/6-proof/prove-pr-report.mjs` covers this. The use of a merge commit instead of a rebase: not checked yet.

4. npm cache hang on the self-hosted runner
   - Problem: in medcheck-web #30, run 53136771728 on `825fabd`, all test steps passed, then "Post Set up Node.js" (the `cache: npm` save) ran from 14:21 to 14:35 (UTC+2) and was cancelled. Commit `e78565f` removed `cache: npm`.
   - Rule: do not set `cache: npm` in `actions/setup-node` on the self-hosted runner.
   - How it is checked: not checked yet.

5. claude-review and bot authors
   - Problem: medcheck-web run 53145433663, started by `cursor[bot]`, failed with "Workflow initiated by non-human actor: cursor (type: Bot). Add bot to allowed_bots list or use '*' to allow all bots."
   - Rule: the claude-review workflow sets `allowed_bots: 'cursor[bot]'` (medcheck-web #32).
   - How it is checked: not checked yet.

6. Node 22
   - Problem: on minis `node` is v26.15.0 (`/srv/srif/tools/.local__share__node-v26.15.0-linux-x64`), and `npx` starts with `#!/usr/bin/env node`, so `npx` runs Node 26. A local run of medcheck-web #35 was on Node 26 while CI used Node 22.
   - Rule: run checks on Node 22, as the workflows pin with `node-version: '22'`.
   - How it is checked: `layers/0-base/check.sh` (part of `make check-0`) fails when `node --version` in the factory container is not v22.x. The host Node version: not checked yet.

7. Broad Stryker disable
   - Problem: one `// Stryker disable all` turned medcheck-web #24 from FAIL (72.8%) into PASS.
   - Rule: a PR that adds `disable all` or a file-wide Stryker disable fails the sensitivity gate. Only `// Stryker disable next-line <mutator>: <reason>` is allowed.
   - How it is checked: software-factory PR #34, merged as `afd5980`: `layers/6-proof/test-sensitivity.mjs` fails a PR that adds a broad Stryker disable, and `make prove-sensitivity` runs `layers/6-proof/prove-test-sensitivity.mjs`, including the `broad-disable-check-disabled` mutant.

8. Stable screenshots
   - Problem: medcheck-web had `playwright` at `latest`, and two Schedule stories were screenshotted before fonts loaded, so their screenshots were unstable.
   - Rule: pin Playwright (and so Chromium) to an exact version, and preload fonts in Storybook before screenshots (medcheck-web #35).
   - How it is checked: the `browser` job in medcheck-web #35 runs the screenshot comparison. In software-factory: not checked yet.
