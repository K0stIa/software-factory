# Review findings: merge into target branch without checkout

Scope: PR #13 (`fix/merge-target-branch`). `noodle worktree merge --into <target>` lands on the target branch without checking it out in the main clone or touching that clone's HEAD and working tree.

## Recorded (Medium, non-blocking, proposal only)

1. **Shared `sf-factory` compose container and global container counts collide across concurrent verifications.** `compose.yaml` fixes the compose project name (`name: sf`) and the container name (`container_name: sf-factory`), and mounts the current repo at `/work`. A second verification that runs `podman compose up` recreates that one container on its own checkout, so the first run's `make check` then fails with `service "factory" is not running` or runs against the other checkout. `make down` in one run stops the container the other run is using. prove-2 also counts containers by the global `sf-` name prefix, so another run's gate containers look like leftovers of this run. Observed on 2026-12-31 while two fresh-clone verifications ran at the same time. Proposal (architecture, not implemented here): give each verification its own compose project name, for example `COMPOSE_PROJECT_NAME=sf-<run-id>` with no fixed `container_name`, and scope prove-2's container counting to that project. Until then, concurrent verifications must serialize on one lock.
