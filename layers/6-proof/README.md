# Layer 6: Proof

Status: built.

Done means a video of real use, not "it compiles".

## What it runs

- `control.mjs`: builds `app/`, serves it via `vite preview` on a free loopback port, drives it in headless Chromium via Playwright, asserts visible user behavior, checks for zero console/page errors, and records a `.webm` video into `evidence/layer6/latest.webm` (gitignored).
- `check.sh` (`make check-6`): runs `control.mjs` and fails if behavior breaks or no non-empty `.webm` video is produced.
- `prove.sh` (`make prove-6`): verifies clean head passes and two planted behavior bugs (`broken-click`, `broken-greeting`) are caught.
- `chrome-devtools-mcp`: skipped to keep image size small; Playwright + Chromium already drives the real browser and records video.
