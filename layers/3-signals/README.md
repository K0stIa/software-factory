# Layer 3: Signals

Status: built.

Work arrives as events; noise is suppressed; only grouped decisions reach the owner.

## What it runs

- `watcher.mjs`: watches a local file inbox (`inbox/*.json`) and listens for `POST /signal` on the internal `sf` container network (no host port published). Drops `info` and `noise` events, groups related `decision`/`alert` events by `group`, and writes `digest.json` + `digest.md`.
- `check.sh` (`make check-3`): sends 5 mixed events (2 noise via file drop, 2 related decisions via file + webhook, 1 alert via webhook) and verifies grouping + noise suppression.
- `prove.sh` (`make prove-3`): verifies clean head passes and two planted mutants (`noise-leaks`, `no-grouping`) are caught.
