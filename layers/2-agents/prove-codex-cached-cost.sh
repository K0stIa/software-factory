#!/bin/sh
# Behavioral proof: Codex cached_input_tokens are billed below the input rate.
# Mutant: bill cached input at the full input rate; the cached-input test must fail.
set -u
GO_BIN="${GO_BIN:-$(command -v go || echo "$HOME/.local/go/bin/go")}"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fail=0

echo "--- Check: Codex cached input is billed below the input rate ---"
if (cd noodle && "$GO_BIN" test ./dispatcher/ -run 'TestCodexCachedInputBilledBelowInputRate|TestCodexCostFromTokensIsEstimated' -count=1) > "$tmp/head.log" 2>&1; then
  echo "  PASS head: cached input billed at the cached rate"
else
  echo "  FAIL head: cached-input cost test failed"; sed 's/^/    /' "$tmp/head.log"; fail=1
fi

mkdir -p "$tmp/mutant"
cp -a noodle "$tmp/mutant/noodle"
src="$tmp/mutant/noodle/dispatcher/podman_dispatcher.go"
sed -i 's/codexCachedUSDPer1KTokens = 0.0015/codexCachedUSDPer1KTokens = 0.015/' "$src"
if ! grep -q 'codexCachedUSDPer1KTokens = 0.015' "$src"; then
  echo "  SURVIVED mutant codex-cached-as-input: mutant replacement did not apply"; fail=1
elif (cd "$tmp/mutant/noodle" && "$GO_BIN" test ./dispatcher/ -run 'TestCodexCachedInputBilledBelowInputRate' -count=1) > "$tmp/mut.log" 2>&1; then
  echo "  SURVIVED mutant codex-cached-as-input: test passed with cached input billed as input"; fail=1
elif grep -qF 'cached input must be billed below' "$tmp/mut.log"; then
  echo "  CAUGHT mutant codex-cached-as-input: $(grep -F 'cached input must be billed below' "$tmp/mut.log" | head -n 1 | sed 's/^ *//')"
else
  echo "  SURVIVED mutant codex-cached-as-input: mutant failed without the expected assertion"; sed 's/^/    /' "$tmp/mut.log"; fail=1
fi
exit $fail
