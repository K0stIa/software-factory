# AGENTS.md

## Intent first (Layer 1)

In your first message before any change, restate in your own words the goal and the problem being solved, then name the smallest change that meets it. Most bad changes start before the first line of code.

Public MIT pstack skills (`poteto-mode`, `how`, `in-your-own-words`, `principle-*`) are mounted inside `localhost/sf-agent:local` at `$PSTACK_SKILLS` (`/opt/pstack/skills`).

## Done means evidence

A task is done only with evidence: the command and its real output, a link, or a commit SHA. "It compiles" or "should work" is not evidence. Run checks inside the container (`make check`), not on the host.

## Layer rules

- Layer 1 (Intent): restate goal + smallest change first; keep the Mermaid factory diagram in `README.md` accurate.
- Layer 2 (Agents): lead mounts the repo read-only and never edits code; each worker gets a fresh `sf-worker-*` container on a repo copy; respect the ledger budget cap.
- Layer 3 (Signals): drop noise/info events, group related events, surface only decisions in the digest.
- Layer 4 (Codebase): if you correct the same mistake twice, add a rule so the wrong way fails the build. Do not weaken a rule to make a change pass.
- Layer 5 (Cleanup): add the rule first, then delete the old copies. Do not leave unused files, exports or dependencies.
- Layer 6 (Proof): done means a Playwright `.webm` video of the user journey and a fresh agent trying to break it.
- Every gate must bite. When you add a gate, add a mutant to its `prove-*` script and show the mutant fails.
- Layer 7 (Math: Bombadil, TLA+, Lean) is not built yet. Do not claim formal proofs exist.

## Limits

- No secrets in the repo. Auth tokens live only in `secrets/` (gitignored, access token only, never refresh tokens).
- Do not mount host paths other than this repo.
- Do not push or deploy without the owner's word.

## Test runs

While iterating, use sh layers/2-agents/prove.sh --fast. Run the full sh layers/2-agents/prove.sh for the final verification before review. Fast mode reuses the last passing full run when inputs are unchanged, runs only the head check when only docs or unrelated layers changed, and otherwise runs every check. Only a passing default full run records a cached PASS.
