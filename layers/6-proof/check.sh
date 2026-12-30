#!/bin/sh
# Layer 6, Proof: drive the built app in headless Chromium and require a real .webm video.
set -u
out_dir=${EVIDENCE_DIR:-evidence/layer6}
out=$(node layers/6-proof/control.mjs --out "$out_dir" 2>&1); code=$?
echo "$out"
if [ "$code" -eq 0 ] && [ -s "$out_dir/latest.webm" ]; then
  echo "check-6: ALL PASS"
else
  echo "check-6: FAIL"
  exit 1
fi
