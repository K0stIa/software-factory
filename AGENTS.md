# AGENTS.md

## Intent first

Before any change, restate in your own words the goal and the problem being solved, then name the smallest change that meets it. Most bad changes start before the first line of code.

## Done means evidence

A task is done only with evidence: the command and its real output, a link, or a commit SHA. "It compiles" or "should work" is not evidence. Run checks inside the container (`make check`), not on the host.

## Layer rules

- Layer 4: if you correct the same mistake twice, add a rule so the wrong way fails the build. Do not weaken a rule to make a change pass.
- Layer 5: add the rule first, then delete the old copies. Do not leave unused files, exports or dependencies.
- Every gate must bite. When you add a gate, add a mutant to its `prove-*` script and show the mutant fails.
- Layers 6, 3, 2 and 7 are not built yet. Do not claim proof, signals or agents exist.

## Limits

- No secrets in the repo. Keys only through the environment at run time.
- Do not mount host paths other than this repo.
- Do not push or deploy without the owner's word.
