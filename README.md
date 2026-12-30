# Software Factory

An isolated build of the 7-layer Software Factory described by Codez (@0xCodez) from Lauren Tan's setup: https://x.com/0xCodez/status/2137946611636490336

Everything runs in rootless podman on its own network `sf`. Nothing from other services on the host is mounted. No model, agent CLI or API key is part of this round. If a later layer needs a key, it comes from the environment at run time and lives under `secrets/`, which git ignores.

## The 7 layers

| Layer | Name | Idea | Tools | Status |
|---|---|---|---|---|
| 1 | Intent | Agree on the goal before code: restate it in your own words | pstack, how, mermaid | rule written in AGENTS.md, tools not installed |
| 2 | Agents | One lead that never codes, workers each on its own computer | noodle, claude-code, codex | not built, needs model access |
| 3 | Signals | Work arrives as events; only decisions reach the owner | Slack, Linear, or a local queue | not built |
| 4 | Codebase | Fix the repo, not the agent: the wrong way does not build | oxlint, dependency-cruiser, TypeScript strict, React Compiler | built |
| 5 | Cleanup | Remove the bad examples agents copy | ast-grep, knip | built |
| 6 | Proof | Done means a video; fresh agents try to break it | Playwright, Chrome DevTools | not built |
| 7 | Math | Only for parts that must never break | Bombadil, TLA+, Lean | not built |

## Build order

Page 10 of the post: fix the ground first and add the agents last.

1. Base and isolation (phase 0).
2. Block it: layer 4.
3. Clean up: layer 5.
4. Prove it: layer 6.
5. Automate: layer 3.
6. Add agents: layer 2.
7. Math: layer 7, last.

Layer 1 is a habit used at every step.

## Target

`app/` is a small React demo (Vite + TypeScript, strict). Layers 4 and 5 check it.

## Run

```sh
make up        # build localhost/sf-factory:local and start sf-factory on network sf
make check     # check-0, check-4, check-5 inside the container
make check-0   # isolation and npm egress
make check-4   # tsc strict, oxlint, dependency-cruiser, React Compiler, vite build
make prove-4   # clean head passes; four planted mutants each fail check-4
make check-5   # ast-grep, knip
make prove-5   # clean head passes; four planted mutants each fail check-5
make down      # stop and remove the sf stack
```

`prove-*` copies the repo to `/tmp` inside the container, plants one bad change per copy, and expects `check-*` to fail with that tool's error. The committed tree is not touched.

Each `layers/<n>-<name>/` folder holds that layer's config and a README.
