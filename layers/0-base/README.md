# Layer 0: base and isolation

Status: built.

- `Containerfile`: `node:22-slim` plus git and make, runs as user `node`.
- `compose.yaml`: container `sf-factory`, network `sf`, `userns_mode: keep-id`, only the repo mounted at `/work`, no host ports.
- `check.sh`: non-root, Node 22, npm registry returns 200, host paths such as `/home/kos/.claude` are not visible, no mount besides `/work`.

Run: `make up && make check-0`.
