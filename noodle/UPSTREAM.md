# Vendored Upstream: poteto/noodle

- **Repository**: https://github.com/poteto/noodle
- **Upstream Commit SHA**: `82d2921c52370f23f29086de81ccfb600939c037` (2026-03-19)
- **License**: MIT License — Copyright (c) 2026 Lauren Tan (preserved verbatim in `noodle/LICENSE`).

## Modifications in Software Factory

1. `worktree/worktree_integration_prune_test.go`: added `git remote set-head origin -a` after `git fetch origin` in `TestIntegrationBranchAutoDiscovery` so modern Git populates `refs/remotes/origin/HEAD`.
2. `dispatcher/host_forbidden.go` & `dispatcher/factory.go`: host `process` runtime is fail-closed by default (`SF_ALLOW_HOST_PROCESS=1` required only for upstream host-process unit tests), preventing any silent fallback from Podman to host execution.
3. `dispatcher/podman_dispatcher.go`: first-class rootless Podman runtime executing every session inside `localhost/sf-agent:local` on network `sf`, mounting the repo read-only (`:ro,Z`) for lead/schedule/review roles, copying only access tokens from `secrets/`, enforcing our Lean-verified atomic budget ledger (`layers/2-agents/ledger.mjs`) pre-spawn, and passing `--max-budget-usd` to Claude sessions.
4. `loop/gate.go` & `loop/cook_merge.go`: deterministic pre-merge gate runner (`SF_GATE_CMD`, default `layers/2-agents/noodle-gate.mjs`) blocking merges unless diff-cap, Layers 4–6, and optional blind review / SPEC acceptance pass.
5. `loop/defaults.go` & `config/types_defaults.go`: registers `podman` as the default runtime and wires `GateRunner`.
