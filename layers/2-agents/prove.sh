#!/bin/sh
# Layer 2 proof: clean head passes; bad worker output is rejected; over-budget, ticket-cap,
# concurrent budget races, DAG queue ordering, and secret redaction are verified.
set -u
# Modes: full (default) runs every check and mutant. Fast (PROVE_MODE=fast or --fast) is for
# iteration: returns the cached PASS if inputs did not change since the last passing full run;
# otherwise checks only the head for docs or unrelated layers, and runs everything for any other
# change. Final verification (Dn) must use full mode. See layers/2-agents/README.md.
prove_mode="${PROVE_MODE:-full}"
for a in "$@"; do
  case "$a" in
    --fast) prove_mode=fast ;;
    --full) prove_mode=full ;;
    *) echo "prove-2: unknown argument $a (use --fast or --full)"; exit 2 ;;
  esac
done
case "$prove_mode" in full|fast) ;; *) echo "prove-2: PROVE_MODE must be full or fast"; exit 2 ;; esac

# Dependency cache: `noodle worktree create` runs `npm ci`, which unpacks ~360 MB of
# node_modules into a throwaway worktree. The shim hard-links a cached copy instead.
prove_root=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
SF_PROVE_REAL_NPM=$(command -v npm || true)
SF_PROVE_NPM_CACHE="${SF_PROVE_NPM_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/sf-prove/npm}"
export SF_PROVE_REAL_NPM SF_PROVE_NPM_CACHE
if [ -n "$SF_PROVE_REAL_NPM" ] && [ -z "${SF_PROVE_NO_NPM_CACHE:-}" ]; then
  PATH="$prove_root/layers/2-agents/prove-cache:$PATH"
  export PATH
fi
# Scratch on tmpfs when available, sufficiently free and executable (override with SF_PROVE_TMPDIR).
if [ -z "${SF_PROVE_TMPDIR:-}" ] && [ -d /dev/shm ] && [ -w /dev/shm ]; then
  # Verifier measured a 58.7 MiB peak of the scratch dir on warm full, cold-npm full and
  # --fast layer-2 runs: the local clones merge-gate and merge-target (~29 MiB each) coexist.
  # Use tmpfs only with at least 128 MiB free (~2.2x that peak).
  prove_shm_free=$(df -Pk /dev/shm 2>/dev/null | awk 'END { print $4 }')
  case "$prove_shm_free" in
    ''|*[!0-9]*) ;;
    *) if [ "$prove_shm_free" -ge 131072 ]; then SF_PROVE_TMPDIR=/dev/shm; fi ;;
  esac
fi
prove_tmpdir="${SF_PROVE_TMPDIR:-/tmp}"
tmp=$(mktemp -d "$prove_tmpdir/sf-prove-2.XXXXXX") || {
  echo "prove-2: FAIL cannot create scratch directory in $prove_tmpdir" >&2
  exit 1
}
restore_provider_auth() {
  if [ -n "${prove_auth_hidden:-}" ] && [ -d "$prove_auth_hidden" ]; then
    rm -rf secrets
    mv "$prove_auth_hidden" secrets
    prove_auth_hidden=
  fi
}
prove_on_exit() {
  prove_exit_code=$?
  restore_provider_auth
  if [ "$prove_exit_code" -ne 0 ]; then
    case "$tmp" in
      /dev/shm/*)
        {
          echo "prove-2: run failed; scratch directory $tmp was on shared tmpfs (/dev/shm)."
          df -k /dev/shm || true
          echo "prove-2: if tmpfs ran out of space, rerun on disk with SF_PROVE_TMPDIR=/tmp sh layers/2-agents/prove.sh"
        } >&2
        ;;
    esac
  fi
  rm -rf "$tmp"
  exit "$prove_exit_code"
}
trap prove_on_exit EXIT
# dash does not run the EXIT trap when a fatal signal terminates the shell.
trap 'restore_provider_auth; rm -rf "$tmp"; exit 130' INT
trap 'restore_provider_auth; rm -rf "$tmp"; exit 143' TERM
trap 'restore_provider_auth; rm -rf "$tmp"; exit 129' HUP
# On a noexec filesystem, PATH lookup skips the fake podman stub and reaches the real podman.
prove_can_exec() {
  (printf '#!/bin/sh\nexit 0\n' > "$tmp/exec-probe" &&
   chmod +x "$tmp/exec-probe" &&
   "$tmp/exec-probe") >/dev/null 2>&1
}
prove_executable=0
if prove_can_exec; then
  prove_executable=1
else
  case "$prove_tmpdir" in
    /dev/shm|/dev/shm/)
      rm -rf "$tmp"
      tmp=$(mktemp -d /tmp/sf-prove-2.XXXXXX) || {
        echo "prove-2: FAIL cannot create scratch directory in /tmp" >&2
        exit 1
      }
      if prove_can_exec; then prove_executable=1; fi
      ;;
  esac
fi
if [ "$prove_executable" -ne 1 ]; then
  echo "prove-2: FAIL cannot execute scripts in scratch directory $tmp; refusing to run because the fake podman stub would be bypassed" >&2
  exit 1
fi
rm -f "$tmp/exec-probe"
# Child processes share the scratch directory removed by the traps.
# GOCACHE is left unchanged so the Go build cache remains persistent.
TMPDIR="$tmp"
export TMPDIR
fail=0

# Fast-mode stamp: fingerprint of the inputs of prove-2 (tracked and untracked files, HEAD).
prove_stamp_file="$(git rev-parse --git-common-dir 2>/dev/null || echo .git)/sf-prove-2.full-pass"
prove_fingerprint() {
  {
    git rev-parse HEAD 2>/dev/null
    git ls-files -co --exclude-standard -z 2>/dev/null | sort -z | xargs -0 -r sha256sum 2>/dev/null
  } | sha256sum | cut -d' ' -f1
}
# Record the inputs as they are before any test can change them.
prove_initial_fingerprint=$(prove_fingerprint)
if [ "$prove_mode" = fast ]; then
  if [ -f "$prove_stamp_file" ] && [ "$(cat "$prove_stamp_file")" = "$prove_initial_fingerprint" ]; then
    echo "prove-2 fast: inputs unchanged since the last passing full run; nothing to re-prove"
    echo "prove-2 fast: PASS cached (not a final verification; run full mode for Dn)"
    exit 0
  fi
  echo "prove-2 fast: inputs changed since the last passing full run"
fi
# Any actual run invalidates the previous pass; only a successful full run restores it.
rm -f "$prove_stamp_file" || { echo "prove-2: FAIL cannot remove previous pass stamp"; exit 1; }

# Fast mode scope: compare against the merge base with origin/main (plus uncommitted files).
prove_changed=""
if [ "$prove_mode" = fast ]; then
  mb=$(git merge-base HEAD origin/main 2>/dev/null || true)
  prove_scope=all
  # Without a merge base, committed changes are unknown: run everything.
  if [ -n "$mb" ] &&
     prove_base_changed=$(git diff --no-renames --name-only "$mb" 2>/dev/null) &&
     prove_local_changed=$(git ls-files -mo --exclude-standard 2>/dev/null); then
    prove_changed=$(printf '%s\n%s\n' "$prove_base_changed" "$prove_local_changed" | sed '/^$/d' | sort -u)
    if [ -n "$prove_changed" ] && ! printf '%s\n' "$prove_changed" | grep -qvE '^(docs/|README\.md$|AGENTS\.md$|layers/(0-base|1-intent|3-signals|7-math)/)'; then
      prove_scope=head
    fi
  fi
  echo "prove-2 fast: scope=$prove_scope"
else
  prove_scope=all
fi

if [ "$prove_scope" = head ]; then
  echo "== head =="
  if node layers/2-agents/noodle-run.mjs --mode check --out "$tmp/head" > "$tmp/head.log" 2>&1; then
    sed 's/^/  /' "$tmp/head.log"
    echo "prove-2 fast: PASS head (only docs or unrelated layers changed; mutants not run, use full mode for final verification)"
    exit 0
  fi
  echo "PROVE FAIL: clean head does not pass"; sed 's/^/  /' "$tmp/head.log"; exit 1
fi

echo "== head =="
if node layers/2-agents/noodle-run.mjs --mode check --out "$tmp/head" > "$tmp/head.log" 2>&1; then
  sed 's/^/  /' "$tmp/head.log"
else
  echo "PROVE FAIL: clean head does not pass"; sed 's/^/  /' "$tmp/head.log"; exit 1
fi

echo "== mutant bad-worker-gate-fail =="
out=$(node layers/2-agents/noodle-run.mjs --mode reject-mutant --out "$tmp/bad-worker" 2>&1); code=$?
if [ "$code" -ne 0 ] && echo "$out" | grep -qF "LEAD STATUS: REJECTED"; then
  echo "  CAUGHT exit=$code"
  echo "$out" | grep -E "(GATE \[FAIL\]|LEAD STATUS: REJECTED|useEffect)" | head -4 | sed 's/^/  /'
else
  echo "  SURVIVED exit=$code"
  echo "$out" | sed 's/^/    /'
  fail=1
fi

echo "== mutant over-budget-cap =="
cat > "$tmp/full-ledger.jsonl" <<'JSONL'
{"ts":"2026-12-30T00:00:00.000Z","cli":"claude","model":"claude-haiku-5-5","role":"worker","ticket":"t0","tokens":1000,"estUsd":100,"exitCode":0}
JSONL
out=$(node layers/2-agents/noodle-run.mjs --mode check --ledger "$tmp/full-ledger.jsonl" --out "$tmp/over-budget" 2>&1); code=$?
if [ "$code" -eq 2 ] && echo "$out" | grep -qF "LEAD REFUSED (BUDGET BLOCKED)"; then
  echo "  CAUGHT exit=$code"
  echo "$out" | head -2 | sed 's/^/  /'
else
  echo "  SURVIVED exit=$code"
  echo "$out" | sed 's/^/    /'
  fail=1
fi

echo "== mutant ticket-exceeds-remaining-budget =="
cat > "$tmp/near-cap.jsonl" <<'JSONL'
{"ts":"2026-12-30T00:00:00.000Z","cli":"claude","model":"claude-haiku-5-5","role":"worker","ticket":"t0","tokens":1000,"estUsd":99.6,"exitCode":0}
JSONL
out=$(node layers/2-agents/noodle-run.mjs --mode check --ledger "$tmp/near-cap.jsonl" --out "$tmp/ticket-cap" 2>&1); code=$?
if [ "$code" -eq 2 ] && echo "$out" | grep -qF "LEAD REFUSED (BUDGET BLOCKED)"; then
  echo "  CAUGHT exit=$code (ticket \$0.50 blocked with \$0.40 remaining)"
else
  echo "  SURVIVED exit=$code"
  echo "$out" | sed 's/^/    /'
  fail=1
fi

echo "== mutant concurrent-budget-race =="
race_ledger="$tmp/race-ledger.jsonl"
: > "$race_ledger"
pids=""
for i in 1 2 3 4; do
  (node layers/2-agents/ledger.mjs --ledger "$race_ledger" --budget-usd 1 --est-usd 0.4 --reserve > "$tmp/race-$i.out" 2>&1; echo $? > "$tmp/race-$i.code") &
  pids="$pids $!"
done
for p in $pids; do wait "$p"; done
ok_cnt=0; blk_cnt=0
for i in 1 2 3 4; do
  c=$(cat "$tmp/race-$i.code")
  if [ "$c" -eq 0 ]; then ok_cnt=$((ok_cnt + 1)); elif [ "$c" -eq 2 ]; then blk_cnt=$((blk_cnt + 1)); fi
done
if [ "$ok_cnt" -eq 2 ] && [ "$blk_cnt" -eq 2 ]; then
  echo "  CAUGHT concurrent race: allowed=$ok_cnt blocked=$blk_cnt (cap=1.00, est=0.40 x 4)"
else
  echo "  SURVIVED concurrent race: allowed=$ok_cnt blocked=$blk_cnt"
  fail=1
fi

echo "== check queue DAG ordering & secret redaction =="
mkdir -p "$tmp/queue"
cat > "$tmp/queue/02-second.json" <<'JSON'
{"id":"t2-second","outcome":"Second step","constraints":["minimal"],"verify":["sh layers/4-codebase/check.sh"],"budgetUsd":0.2,"dependsOn":["t1-first"]}
JSON
cat > "$tmp/queue/01-first.json" <<'JSON'
{"id":"t1-first","outcome":"First step","constraints":["minimal"],"verify":["sh layers/4-codebase/check.sh"],"budgetUsd":0.2}
JSON
out=$(node layers/2-agents/noodle-run.mjs --mode check --queue "$tmp/queue" --out "$tmp/queue-out" 2>&1); code=$?
if [ "$code" -eq 0 ] && echo "$out" | grep -qF "QUEUE SUMMARY: done=t1-first,t2-second"; then
  echo "  PASS queue DAG order: t1-first -> t2-second"
else
  echo "  FAIL queue DAG exit=$code"
  echo "$out" | tail -n 10 | sed 's/^/    /'
  fail=1
fi

node -e '
import("./layers/2-agents/noodle-run.mjs").then(({ redactSecrets }) => {
  const sample = "bot=123456789:AAFakeSecretTokenValue123456789012345 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig";
  const clean = redactSecrets(sample);
  if (clean.includes("AAFakeSecret") || clean.includes("eyJhbGci")) {
    console.error("FAIL secret leaked:", clean);
    process.exit(1);
  }
  console.log("  PASS secret redaction:", clean);
});
' || fail=1

echo "== mutant acceptance: repo missing a required deliverable (compose bot service) =="
acc="$tmp/accept"
mkdir -p "$acc/repo/bot" "$acc/q" "$acc/good"
printf 'services:
  web:
    image: x
' > "$acc/repo/compose.yaml"
printf 'services:
  web:
    image: x
  bot:
    image: x
    command: ["node", "bot/index.mjs"]
' > "$acc/good/compose.yaml"
mkdir -p "$acc/good/bot"
printf 'const commands = ["/start"];
' > "$acc/repo/bot/index.mjs"
cp "$acc/repo/bot/index.mjs" "$acc/good/bot/index.mjs"
cat > "$acc/checklist.json" <<'JSON'
{"items":[{"id":"compose-web","kind":"compose-service","service":"web"},{"id":"compose-bot","kind":"compose-service","service":"bot","commandIncludes":"bot/"},{"id":"bot-start","kind":"source-includes","path":"bot","text":"/start"}]}
JSON
echo '{"id":"noop","outcome":"x","constraints":["c"],"verify":["true"],"budgetUsd":0.1}' > "$acc/q/001.json"
out=$(node layers/2-agents/noodle-run.mjs --queue "$acc/q" --repo "$acc/repo" --out "$acc/out-missing" --acceptance --acceptance-checklist "$acc/checklist.json" --acceptance-rounds 0 2>&1); code=$?
if [ "$code" -ne 0 ] && echo "$out" | grep -qF "ACCEPTANCE: FAIL 1/3 missing: compose-bot" && echo "$out" | grep -qF "RUN STATUS: NOT DONE"; then
  echo "  CAUGHT exit=$code"
  echo "$out" | grep -E "FAIL compose-bot|ACCEPTANCE: FAIL|RUN STATUS" | sed 's/^/  /'
else
  echo "  SURVIVED exit=$code"
  echo "$out" | sed 's/^/    /'
  fail=1
fi
if [ -f "$acc/out-missing/followup-acceptance-1.json" ]; then
  echo "  FAIL follow-up ticket written although --acceptance-rounds 0"; fail=1
fi
out=$(node layers/2-agents/acceptance.mjs --repo "$acc/good" --checklist "$acc/checklist.json" 2>&1); code=$?
if [ "$code" -eq 0 ] && echo "$out" | grep -qF "ACCEPTANCE: PASS 3/3"; then
  echo "  PASS complete repo accepted: ACCEPTANCE: PASS 3/3"
else
  echo "  FAIL complete repo rejected exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi


echo "== mutants lead plan validator =="
pl="$tmp/plan"
mkdir -p "$pl"
cat > "$pl/checklist.json" <<'JSON'
{"items":[{"id":"compose-web","kind":"compose-service","service":"web"},{"id":"compose-bot","kind":"compose-service","service":"bot","commandIncludes":"bot/"},{"id":"bot-start","kind":"source-includes","path":"bot","text":"/start"}]}
JSON
cat > "$pl/good.json" <<'JSON'
{"tickets":[{"id":"001-web","outcome":"Build web app and compose web service","constraints":["minimal"],"verify":["true"],"budgetUsd":1,"covers":["compose-web"]},{"id":"002-bot","outcome":"Add Telegram bot with /start and compose bot service","constraints":["minimal"],"verify":["true"],"budgetUsd":1,"dependsOn":["001-web"],"covers":["compose-bot","bot-start"]}]}
JSON
cat > "$pl/drop-bot.json" <<'JSON'
{"tickets":[{"id":"001-web","outcome":"Build web app and compose web service","constraints":["minimal"],"verify":["true"],"budgetUsd":1,"covers":["compose-web"]},{"id":"002-bot","outcome":"Add Telegram bot with /start","constraints":["minimal"],"verify":["true"],"budgetUsd":1,"dependsOn":["001-web"],"covers":["bot-start"]}]}
JSON
cat > "$pl/cycle.json" <<'JSON'
{"tickets":[{"id":"001-web","outcome":"Build web app and compose web service","constraints":["minimal"],"verify":["true"],"budgetUsd":1,"dependsOn":["002-bot"],"covers":["compose-web"]},{"id":"002-bot","outcome":"Add Telegram bot with /start and compose bot service","constraints":["minimal"],"verify":["true"],"budgetUsd":1,"dependsOn":["001-web"],"covers":["compose-bot","bot-start"]}]}
JSON
cat > "$pl/over.json" <<'JSON'
{"tickets":[{"id":"001-web","outcome":"Build web app and compose web service","constraints":["minimal"],"verify":["true"],"budgetUsd":40,"covers":["compose-web"]},{"id":"002-bot","outcome":"Add Telegram bot with /start and compose bot service","constraints":["minimal"],"verify":["true"],"budgetUsd":40,"dependsOn":["001-web"],"covers":["compose-bot","bot-start"]}]}
JSON
plan_run() {
  node layers/2-agents/noodle-run.mjs --repo "$PWD" --out "$pl/out-$1" --acceptance-checklist "$pl/checklist.json" --plan-file "$pl/$1.json" --budget-usd 60 2>&1
}
out=$(plan_run good); code=$?
if [ "$code" -eq 0 ] && echo "$out" | grep -qF "PLAN: VALID tickets=2" && [ -f "$pl/out-good/plan/001-web.json" ]; then
  echo "  PASS valid plan accepted and written: $(echo "$out" | grep -F 'PLAN: VALID')"
else
  echo "  FAIL valid plan rejected exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi
for m in drop-bot cycle over; do
  out=$(plan_run "$m"); code=$?
  case "$m" in
    drop-bot) want="coverage: acceptance item compose-bot is not covered" ;;
    cycle) want="dependency cycle" ;;
    over) want="exceeds remaining cap" ;;
  esac
  if [ "$code" -ne 0 ] && echo "$out" | grep -qF "$want" && echo "$out" | grep -qF "PLAN REFUSED" && [ ! -d "$pl/out-$m/plan" ]; then
    echo "  CAUGHT mutant plan-$m exit=$code: $(echo "$out" | grep -F "$want" | head -n 1 | sed 's/^ *//')"
  else
    echo "  SURVIVED mutant plan-$m exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
  fi
done


echo "--- Mutant: diff-budget cap rejects oversized diff and parks NOTES.md ---"
db="$tmp/diff-budget"
mkdir -p "$db"
out=$(node layers/2-agents/noodle-run.mjs --mode reject-mutant --repo "$PWD" --out "$db/out" --max-diff-lines 1 2>&1); code=$?
if [ "$code" -ne 0 ] && echo "$out" | grep -qF "diff-budget:" && [ -f "$db/out/parked/001-counter-reset/NOTES.md" ] && [ -f "$db/out/questions.md" ]; then
  echo "  CAUGHT mutant diff-budget exit=$code: $(echo "$out" | grep -F 'diff-budget:' | head -n 1)"
else
  echo "  SURVIVED mutant diff-budget exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi

echo "--- Mutant: shift stop-time (--max-minutes 0) halts dispatch and parks remaining tickets ---"
st="$tmp/stop-at"
mkdir -p "$st/q"
cat > "$st/q/001-a.json" <<'JSON'
{"id":"001-a","outcome":"First ticket","constraints":["minimal"],"verify":["true"],"budgetUsd":1}
JSON
cat > "$st/q/002-b.json" <<'JSON'
{"id":"002-b","outcome":"Second ticket","constraints":["minimal"],"verify":["true"],"budgetUsd":1}
JSON
out=$(node layers/2-agents/noodle-run.mjs --mode check --repo "$PWD" --queue "$st/q" --out "$st/out" --max-minutes 0 2>&1); code=$?
if [ "$code" -eq 0 ] && echo "$out" | grep -qF "SHIFT STOP: deadline reached, parked=001-a,002-b" && [ -f "$st/out/parked/001-a/NOTES.md" ] && [ -f "$st/out/parked/002-b/NOTES.md" ] && [ ! -d "$st/out/001-a" ]; then
  echo "  CAUGHT mutant shift-stop: $(echo "$out" | grep -F 'SHIFT STOP:')"
else
  echo "  SURVIVED mutant shift-stop exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi


echo "--- Mutant: blind diff reviewer FAIL rejects passing ticket ---"
rv="$tmp/review"
mkdir -p "$rv"
printf '%s\n' '{"findings":[{"category":"test-weakened","severity":"high","file":"Counter.tsx","line":5,"message":"weakened assertion in test"}]}' > "$rv/fail.txt"
printf 'Looks mostly good to me, probably ship it\n' > "$rv/ambig.txt"
printf '%s\n' '{"findings":[]}' > "$rv/pass.txt"
out=$(node layers/2-agents/noodle-run.mjs --mode check --repo "$PWD" --out "$rv/out-fail" --review-file "$rv/fail.txt" 2>&1); code=$?
if [ "$code" -ne 0 ] && echo "$out" | grep -qF "GATE [FAIL] blind-review:" && [ -f "$rv/out-fail/parked/001-counter-reset/NOTES.md" ]; then
  echo "  CAUGHT mutant blind-review-fail exit=$code: $(echo "$out" | grep -F 'GATE [FAIL] blind-review:')"
else
  echo "  SURVIVED mutant blind-review-fail exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi
out=$(node layers/2-agents/noodle-run.mjs --mode check --repo "$PWD" --out "$rv/out-ambig" --review-file "$rv/ambig.txt" 2>&1); code=$?
if [ "$code" -ne 0 ] && echo "$out" | grep -qF "ambiguous reviewer output"; then
  echo "  CAUGHT mutant blind-review-ambiguous exit=$code: $(echo "$out" | grep -F 'ambiguous reviewer output')"
else
  echo "  SURVIVED mutant blind-review-ambiguous exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi
out=$(node layers/2-agents/noodle-run.mjs --mode check --repo "$PWD" --out "$rv/out-pass" --review-file "$rv/pass.txt" 2>&1); code=$?
if [ "$code" -eq 0 ] && echo "$out" | grep -qF "GATE [PASS] blind-review: PASS"; then
  echo "  PASS blind-review PASS accepted"
else
  echo "  FAIL blind-review PASS rejected exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi

echo "--- Check: --branch-prefix creates isolated local ticket branch without mutating base branch ---"
br="$tmp/branch-repo"
wc="$tmp/branch-worker"
mkdir -p "$br" "$wc"
git -C "$br" init -q -b main
git -C "$br" config user.name "sf-test"
git -C "$br" config user.email "sf-test@local"
echo "hello" > "$br/README.md"
git -C "$br" add README.md && git -C "$br" commit -q -m "init"
cp "$br/README.md" "$wc/README.md"
echo "feature" > "$wc/feature.txt"
node --input-type=module -e '
  import fs from "node:fs";
  import path from "node:path";
  import { spawnSync } from "node:child_process";
  import { commitOnBranch } from "./layers/2-agents/caps.mjs";
  const repo = process.argv[1];
  const wc = process.argv[2];
  const base = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const br = commitOnBranch({
    workerCopy: wc,
    repoRoot: repo,
    ticketId: "001-branch-test",
    branchPrefix: "night/",
    applyFn: (src, dst) => fs.cpSync(path.join(src, "feature.txt"), path.join(dst, "feature.txt")),
    commitFn: (r, id) => {
      spawnSync("git", ["-C", r, "add", "-A"]);
      spawnSync("git", ["-C", r, "commit", "-m", "feat(factory): apply ticket " + id]);
      return spawnSync("git", ["-C", r, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).stdout.trim();
    },
  });
  const mainNow = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const curBranch = spawnSync("git", ["-C", repo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const featSha = spawnSync("git", ["-C", repo, "rev-parse", br.branch], { encoding: "utf8" }).stdout.trim();
  if (curBranch !== "main" || mainNow !== base || featSha === base || fs.existsSync(path.join(repo, "feature.txt"))) {
    console.error("FAIL branch isolation", { curBranch, mainNow, base, featSha });
    process.exit(1);
  }
  console.log("  PASS branch-per-ticket isolated " + br.branch + " @ " + br.sha + " (base " + br.baseRef + " unchanged)");
' "$br" "$wc" || { echo "  FAIL branch-per-ticket check"; fail=1; }


echo "--- Check: morning digest <=25 lines, biggest diff first, cents & parked decisions ---"
dg="$tmp/digest"
mkdir -p "$dg/t-small" "$dg/t-big" "$dg/parked/t-park"
cat > "$dg/queue-summary.json" <<'JSON'
{"total":3,"done":["t-small","t-big"],"failed":["t-park"],"parked":[],"blocked":[]}
JSON
cat > "$dg/t-small/result.json" <<'JSON'
{"ticketId":"t-small","status":"done","branch":"night/t-small","diffStats":{"added":5,"removed":2,"total":7}}
JSON
cat > "$dg/t-big/result.json" <<'JSON'
{"ticketId":"t-big","status":"done","branch":"night/t-big","diffStats":{"added":120,"removed":30,"total":150}}
JSON
printf '# Parked: t-park\n- Failure: test failed on port 3000\n' > "$dg/parked/t-park/NOTES.md"
printf '%s\n' '- [t-park] (gate_failed): test failed on port 3000' > "$dg/questions.md"
printf '{"ticketId":"t-big","actualUsd":0.42}\n{"ticketId":"t-small","actualUsd":0.13}\n{"ticketId":"t-park","actualUsd":0.05}\n' > "$dg/ledger.jsonl"
node layers/2-agents/digest.mjs --out "$dg" --ledger "$dg/ledger.jsonl" > "$dg/out.md"
dlines=$(wc -l < "$dg/morning-digest.md")
big_line=$(grep -n "t-big" "$dg/morning-digest.md" | head -n 1 | cut -d: -f1)
small_line=$(grep -n "t-small" "$dg/morning-digest.md" | head -n 1 | cut -d: -f1)
if [ "$dlines" -le 25 ] && [ -n "$big_line" ] && [ -n "$small_line" ] && [ "$big_line" -lt "$small_line" ] && grep -qF "(60c)" "$dg/morning-digest.md" && grep -qF "t-park" "$dg/morning-digest.md"; then
  echo "  PASS morning digest ($dlines lines <= 25, biggest diff first, 60c total)"
else
  echo "  FAIL morning digest (lines=$dlines)"; cat "$dg/morning-digest.md" | sed 's/^/    /'; fail=1
fi

echo "--- Mutant: Lander batch-of-3 bisect isolates 1 broken branch and lands 2 good branches ---"
lr="$tmp/lander-repo"
mkdir -p "$lr"
git -C "$lr" init -q -b main
git -C "$lr" config user.name "sf-test"
git -C "$lr" config user.email "sf-test@local"
echo "ok" > "$lr/base.txt"
git -C "$lr" add base.txt && git -C "$lr" commit -q -m "init"
for b in good-1 bad-2 good-3; do
  git -C "$lr" checkout -q -b "night/$b" main
  if [ "$b" = "bad-2" ]; then echo "BROKEN" > "$lr/$b.txt"; else echo "ok" > "$lr/$b.txt"; fi
  git -C "$lr" add "$b.txt" && git -C "$lr" commit -q -m "add $b"
done
git -C "$lr" checkout -q main
node --input-type=module -e '
  import fs from "node:fs";
  import path from "node:path";
  import { landGitBranches } from "./layers/2-agents/lander.mjs";
  const repo = process.argv[1];
  const r = await landGitBranches({
    repoRoot: repo,
    baseBranch: "main",
    branches: ["night/good-1", "night/bad-2", "night/good-3"],
    verifyCmd: "! grep -rq BROKEN *.txt",
    batchSize: 3,
  });
  const ok = r.landed.join(",") === "night/good-1,night/good-3"
    && r.rejected.join(",") === "night/bad-2"
    && fs.existsSync(path.join(repo, "good-1.txt"))
    && fs.existsSync(path.join(repo, "good-3.txt"))
    && !fs.existsSync(path.join(repo, "bad-2.txt"));
  if (!ok) {
    console.error("FAIL lander bisect", r);
    process.exit(1);
  }
  console.log("  CAUGHT mutant lander-bisect: landed=" + r.landed.join(",") + " rejected=" + r.rejected.join(",") + " calls=" + r.testCalls);
' "$lr" || { echo "  SURVIVED mutant lander-bisect"; fail=1; }


# The retained proofs below still exercise noodle; check-2 no longer builds it.
make -C "$prove_root" build-noodle || { echo "PROVE FAIL: cannot build noodle"; exit 1; }

echo "--- Mutant (noodle-core): host process runtime refused (fail-closed) ---"
GO_BIN="${HOME}/.local/go/bin/go"
[ -x "$GO_BIN" ] || GO_BIN="go"
if (cd noodle && "$GO_BIN" test ./dispatcher -run TestHostProcessForbidden -count=1 >/dev/null 2>&1); then
  echo "  CAUGHT mutant host-process-forbidden (ErrHostProcessForbidden)"
else
  echo "  SURVIVED mutant host-process-forbidden"; fail=1
fi

echo "--- Mutant (noodle-core): over-budget ledger refuses Podman container spawn ---"
if (cd noodle && "$GO_BIN" test ./dispatcher -run TestPodmanDispatcherBudgetExceededRefusesSpawn -count=1 >/dev/null 2>&1); then
  echo "  CAUGHT mutant podman-budget-exceeded (container not spawned)"
else
  echo "  SURVIVED mutant podman-budget-exceeded"; fail=1
fi

echo "--- Mutant (noodle-core): deterministic gate failure blocks noodle worktree merge ---"
if (cd noodle && "$GO_BIN" test ./loop -run TestMergeGateBlocksMergeOnFailure -count=1 >/dev/null 2>&1); then
  echo "  CAUGHT mutant merge-gate-blocks-merge (Worktree.Merge calls=0)"
else
  echo "  SURVIVED mutant merge-gate-blocks-merge"; fail=1
fi

echo "--- Mutant (noodle-core): driver dispatches agents only through bin/noodle dispatch (PodmanDispatcher) ---"
pd="$tmp/podman-path"
mkdir -p "$pd"
# Any podman invocation in the driver other than the read-only lead probe is a second dispatch path.
podman_calls=$(grep -c '"podman"' layers/2-agents/noodle-run.mjs || true)
if [ "$podman_calls" -eq 1 ] && grep -q 'sf-noodle-lead-' layers/2-agents/noodle-run.mjs && grep -q '"dispatch"' layers/2-agents/noodle-run.mjs && ./bin/noodle dispatch --help 2>&1 | grep -q 'PodmanDispatcher'; then
  echo "  CAUGHT mutant parallel-podman-dispatch: podman calls in noodle-run.mjs=$podman_calls (read-only lead probe only), agents go through noodle dispatch"
else
  echo "  SURVIVED mutant parallel-podman-dispatch: podman calls=$podman_calls"; fail=1
fi
# Budget refusal happens inside PodmanDispatcher before any container exists.
before=$(podman ps -a --format '{{.Names}}' | grep -c '^sf-noodle-' || true)
cat > "$pd/full.jsonl" <<'JSONL'
{"ts":"2026-12-31T00:00:00Z","estUsd":100,"cli":"claude"}
JSONL
out=$(SF_FACTORY_DIR="$PWD" SF_LEDGER="$pd/full.jsonl" ./bin/noodle dispatch --role worker --provider claude --model claude-haiku-5-5 --worktree "$PWD" --prompt probe --budget-usd 0.5 --name budget-probe 2>&1); code=$?
after=$(podman ps -a --format '{{.Names}}' | grep -c '^sf-noodle-' || true)
if [ "$code" -ne 0 ] && echo "$out" | grep -qi 'budget' && [ "$before" -eq "$after" ]; then
  echo "  CAUGHT mutant dispatch-over-budget exit=$code: $(echo "$out" | grep -i budget | head -n 1)"
else
  echo "  SURVIVED mutant dispatch-over-budget exit=$code containers before=$before after=$after"; echo "$out" | sed 's/^/    /'; fail=1
fi

echo "--- Mutant (noodle-core): noodle worktree merge cannot skip the deterministic gate ---"
mg="$tmp/merge-gate"
mkdir -p "$mg"
git clone -q "$PWD" "$mg/repo" 2>/dev/null
(
  cd "$mg/repo" || exit 1
  git checkout -q -B main
  # The gate is stubbed; these checks do not use installed npm dependencies.
  git rm -q --ignore-unmatch package-lock.json
  git -c user.name=t -c user.email=t@t commit -q -m "remove lockfile for merge test" --allow-empty
  "$OLDPWD/bin/noodle" worktree create gate-bad >/dev/null 2>&1
  echo "bad" > .worktrees/gate-bad/gate-bad.txt
  git -C .worktrees/gate-bad add -A
  git -C .worktrees/gate-bad -c user.name=t -c user.email=t@t commit -q -m "gate-bad change"
)
before=$(git -C "$mg/repo" rev-parse HEAD)
out=$(cd "$mg/repo" && SF_GATE_CMD="echo GATE_RAN_AND_FAILED; exit 1" "$OLDPWD/bin/noodle" worktree merge gate-bad 2>&1); code=$?
after=$(git -C "$mg/repo" rev-parse HEAD)
if [ "$code" -ne 0 ] && echo "$out" | grep -q "GATE_RAN_AND_FAILED" && [ "$before" = "$after" ] && ! git -C "$mg/repo" log --oneline | grep -q "gate-bad change"; then
  echo "  CAUGHT mutant merge-without-gate exit=$code: gate ran and failed, HEAD unchanged $(git -C "$mg/repo" rev-parse --short HEAD)"
else
  echo "  SURVIVED mutant merge-without-gate exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi
out=$(cd "$mg/repo" && SF_FACTORY_DIR="$mg/empty-factory" "$OLDPWD/bin/noodle" worktree merge gate-bad 2>&1); code=$?
after2=$(git -C "$mg/repo" rev-parse HEAD)
if [ "$code" -ne 0 ] && echo "$out" | grep -q "missing" && [ "$before" = "$after2" ]; then
  echo "  CAUGHT mutant merge-missing-gate-script exit=$code: $(echo "$out" | grep missing | head -n 1)"
else
  echo "  SURVIVED mutant merge-missing-gate-script exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi

echo "--- Mutant (noodle-core): canceled dispatch removes its container and settles the ledger ---"
if out=$(node layers/2-agents/prove-dispatch-cancel.mjs 2>&1); then
  echo "$out" | sed 's/^/  /'
else
  echo "  FAIL canceled dispatch cleanup"; echo "$out" | sed 's/^/    /'; fail=1
fi

echo "--- Check (noodle-core): worktree merge lands into an explicit target branch ---"
mt="$tmp/merge-target"
mkdir -p "$mt"
ln -s "$PWD/bin/noodle" "$mt/noodle"
git clone -q -b "$(git branch --show-current)" "$PWD" "$mt/repo" 2>/dev/null
(
  cd "$mt/repo" || exit 1
  git checkout -q -B feature-target
  # A fresh GitHub clone defaults to main, which need not exist locally.
  git update-ref refs/remotes/origin/main HEAD
  git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
  git rm -q --ignore-unmatch package-lock.json
  git -c user.name=t -c user.email=t@t commit -q -m "remove lockfile for merge test" --allow-empty
  "$mt/noodle" worktree create target-ok >/dev/null 2>&1 || exit 1
  echo "landed" > .worktrees/target-ok/landed.txt
  git -C .worktrees/target-ok add -A
  git -C .worktrees/target-ok -c user.name=t -c user.email=t@t commit -q -m "target change"
  SF_GATE_CMD=true "$mt/noodle" worktree merge target-ok --into feature-target
) > "$mt/log" 2>&1
if [ -f "$mt/repo/landed.txt" ] && [ ! -e "$mt/repo/.worktrees/target-ok" ]; then
  echo "  PASS merge into explicit target branch: landed.txt present, worktree removed"
else
  echo "  FAIL merge into explicit target branch"; tail -n 15 "$mt/log" | sed 's/^/    /'; fail=1
fi

echo "--- Check: failed gate preserves detailed output for worker retries ---"
if node --input-type=module - "$tmp" <<'NODE'
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runGates } from "./layers/2-agents/noodle-gate.mjs";
const dir = path.join(process.argv[2], "failure-detail");
fs.mkdirSync(path.join(dir, "repo"), { recursive: true });
const code = await runGates({
  repo: path.join(dir, "repo"), worktree: path.join(dir, "repo"),
  ticket: "detail", outDir: path.join(dir, "out"),
  verify: ["echo 'specific compiler error on line 42'; exit 1"],
});
assert.equal(code, 1);
const result = JSON.parse(fs.readFileSync(path.join(dir, "out", "detail", "result.json"), "utf8"));
assert.match(result.failure, /specific compiler error on line 42/);
console.log("  PASS failed gate preserves detailed output: specific compiler error on line 42");
const tailDir = path.join(process.argv[2], "failure-tail");
fs.mkdirSync(path.join(tailDir, "repo"), { recursive: true });
const tailCode = await runGates({
  repo: path.join(tailDir, "repo"), worktree: path.join(tailDir, "repo"),
  ticket: "tail", outDir: path.join(tailDir, "out"),
  verify: ["sh -c 'i=0; while [ $i -lt 80 ]; do echo \"PASS dummy test line $i padding\"; i=$((i+1)); done; echo \"FAIL real assertion error at tail\"; exit 1'"],
});
assert.equal(tailCode, 1);
const tailResult = JSON.parse(fs.readFileSync(path.join(tailDir, "out", "tail", "result.json"), "utf8"));
assert.match(tailResult.failure, /FAIL real assertion error at tail/);
console.log("  PASS failed gate preserves tail error beyond 1200 chars: FAIL real assertion error at tail");
const diffDir = path.join(process.argv[2], "base-sha-diff");
fs.mkdirSync(path.join(diffDir, "repo", "dist"), { recursive: true });
fs.writeFileSync(path.join(diffDir, "repo", "dist", "bundle.js"), "untracked build artifact");
fs.writeFileSync(path.join(diffDir, "repo", "a.txt"), "hello");
const { spawnSync } = await import("node:child_process");
spawnSync("git", ["init", "-q"], { cwd: path.join(diffDir, "repo") });
spawnSync("git", ["config", "user.name", "t"], { cwd: path.join(diffDir, "repo") });
spawnSync("git", ["config", "user.email", "t@t"], { cwd: path.join(diffDir, "repo") });
spawnSync("git", ["add", "a.txt"], { cwd: path.join(diffDir, "repo") });
spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: path.join(diffDir, "repo") });
const baseSha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: path.join(diffDir, "repo"), encoding: "utf8" }).stdout.trim();
fs.writeFileSync(path.join(diffDir, "repo", "a.txt"), "hello world");
spawnSync("git", ["add", "a.txt"], { cwd: path.join(diffDir, "repo") });
spawnSync("git", ["commit", "-q", "-m", "change"], { cwd: path.join(diffDir, "repo") });
const dCode = await runGates({ repo: path.join(diffDir, "repo"), worktree: path.join(diffDir, "repo"), baseSha, ticket: "diffcheck", outDir: path.join(diffDir, "out"), verify: ["true"] });
assert.equal(dCode, 0);
const wDiff = fs.readFileSync(path.join(diffDir, "out", "diffcheck", "worker.diff"), "utf8");
assert.ok(wDiff.includes("+hello world"));
assert.doesNotMatch(wDiff, /bundle.js/);
console.log("  PASS baseSha git diff excludes untracked dist/ and captures commit diff");
const stagedDir = path.join(process.argv[2], "staged-diff");
fs.mkdirSync(path.join(stagedDir, "repo"), { recursive: true });
const stagedRepo = path.join(stagedDir, "repo");
fs.writeFileSync(path.join(stagedRepo, "a.txt"), "hello");
spawnSync("git", ["init", "-q"], { cwd: stagedRepo });
spawnSync("git", ["add", "a.txt"], { cwd: stagedRepo });
spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: stagedRepo });
const stagedBase = spawnSync("git", ["rev-parse", "HEAD"], { cwd: stagedRepo, encoding: "utf8" }).stdout.trim();
fs.writeFileSync(path.join(stagedRepo, "a.txt"), "staged change");
spawnSync("git", ["add", "-A"], { cwd: stagedRepo });
const sCode = await runGates({ repo: stagedRepo, worktree: stagedRepo, baseSha: stagedBase, ticket: "staged", outDir: path.join(stagedDir, "out"), verify: ["true"] });
assert.equal(sCode, 0);
const sDiff = fs.readFileSync(path.join(stagedDir, "out", "staged", "worker.diff"), "utf8");
assert.match(sDiff, /\+staged change/);
console.log("  PASS baseSha diff includes staged changes that were not committed");
const { buildReviewPassPrompt } = await import("./layers/2-agents/review.mjs");
const rp = buildReviewPassPrompt("bugs-privacy", { id: "t-beh", outcome: "Allow cancel without consent", constraints: ["No skipped tests"] }, "+expect(status).toBe(200)");
assert.match(rp, /Allow cancel without consent/);
assert.match(rp, /behavior change required by the ticket outcome/);
const gateSrc = fs.readFileSync("./layers/2-agents/noodle-gate.mjs", "utf8");
assert.match(gateSrc, /opts\.ticketOutcome/);
const runSrc = fs.readFileSync("./layers/2-agents/noodle-run.mjs", "utf8");
assert.match(runSrc, /ticketOutcome: ticket\.outcome/);
assert.match(runSrc, /intentionally changes existing behavior/);
const { buildBlindReviewPrompt } = await import("./layers/2-agents/review.mjs");
for (const text of [rp, buildBlindReviewPrompt({ id: "t-beh", outcome: "Allow cancel without consent", constraints: [] }, "-expect(status).toBe(409)")]) {
  assert.match(text, /block only if assertions are weakened, skipped, or contradict the outcome/);
  assert.match(text, /weakened/);
  assert.match(text, /skipped tests/);
}
assert.match(runSrc, /GATE \[FAIL\] empty-diff " \+ f\.id/);
console.log("  PASS behavior-change test contract and ticketOutcome forwarding to blind review");
NODE
then :
else
  echo "  FAIL gate failure details"; fail=1
fi

echo "--- Mutant: unknown or dropped flag is refused loudly ---"
out=$(node layers/2-agents/noodle-run.mjs --mode check --out "$tmp/unknown" --no-such-flag 2>&1); code=$?
if [ "$code" -ne 0 ] && echo "$out" | grep -qF "Unknown argument: --no-such-flag"; then
  echo "  CAUGHT mutant unknown-flag exit=$code: $(echo "$out" | grep -F 'Unknown argument' | head -n 1)"
else
  echo "  SURVIVED mutant unknown-flag exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi

echo "--- Mutant: second orchestrator on the same out-dir is refused by the lock ---"
lk="$tmp/lock"
mkdir -p "$lk/out"
sleep 300 &
holder=$!
printf '{"pid":%s,"ts":0}' "$holder" > "$lk/out/.orchestrate.lock"
out=$(node layers/2-agents/noodle-run.mjs --mode check --out "$lk/out" 2>&1); code=$?
kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null
if [ "$code" -ne 0 ] && echo "$out" | grep -qF "Another orchestrator is already running"; then
  echo "  CAUGHT mutant out-dir-lock exit=$code: $(echo "$out" | grep -F 'Another orchestrator' | head -n 1)"
else
  echo "  SURVIVED mutant out-dir-lock exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi
printf '{"pid":%s,"ts":0}' "$holder" > "$lk/out/.orchestrate.lock"
out=$(node layers/2-agents/noodle-run.mjs --mode check --out "$lk/out" 2>&1); code=$?
if [ "$code" -eq 0 ] && [ ! -f "$lk/out/.orchestrate.lock" ]; then
  echo "  PASS stale lock of a dead pid is reclaimed and released at exit"
else
  echo "  FAIL stale lock handling exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi

echo "--- Mutant: --plan without --plan-file runs the lead planning phase (never silently ignored) ---"
lp="$tmp/lead-plan"
mkdir -p "$lp/bin"
cp "$pl/checklist.json" "$lp/checklist.json"
: > "$lp/ledger.jsonl"
# Deterministic planner: this proof must never call a paid model, even with credentials present.
cat > "$lp/bin/podman" <<'SH'
#!/bin/sh
case " $* " in
  *" --name sf-noodle-lead-"*) echo "PASS lead-readonly write-blocked" ;;
  *" --name sf-noodle-plan-lead-"*)
    printf '%s\n' '{"tickets":[{"id":"001-plan","outcome":"Build the web service and bot","constraints":["minimal"],"verify":["true"],"budgetUsd":1,"dependsOn":[],"covers":["compose-web","compose-bot","bot-start"],"cli":"claude","model":"claude-haiku-5-5"}]}' ;;
  *) echo "unexpected podman call in planning proof" >&2; exit 1 ;;
esac
SH
chmod +x "$lp/bin/podman"
out=$(PATH="$lp/bin:$PATH" node layers/2-agents/noodle-run.mjs --plan --repo "$PWD" --out "$lp/out" --acceptance-checklist "$lp/checklist.json" --ledger "$lp/ledger.jsonl" --budget-usd 2 2>&1); code=$?
case "$out" in
  *"LEAD STATUS"*) plan_ok=0 ;;
  *"PLAN BUDGET:"*"PLAN ROUND 1: VALID"*"PLAN: VALID"*) plan_ok=1 ;;
  *) plan_ok=0 ;;
esac
if [ "$code" -eq 0 ] && [ "$plan_ok" -eq 1 ] && [ -f "$lp/out/plan/001-plan.json" ]; then
  echo "  CAUGHT mutant dropped-plan-flag exit=$code: $(echo "$out" | grep -E '^PLAN( ROUND|:)' | tr '\n' ' ')"
else
  echo "  SURVIVED mutant dropped-plan-flag exit=$code (--plan ignored or planning skipped)"; echo "$out" | sed 's/^/    /'; fail=1
fi

echo "--- Mutant: acceptance round produces a follow-up ticket for missing deliverables ---"
af="$tmp/accept-followup"
mkdir -p "$af/repo/bot" "$af/q" "$af/ro/repo/bot" "$af/ro/q"
for d in "$af/repo" "$af/ro/repo"; do
  printf 'services:\n  web:\n    image: x\n' > "$d/compose.yaml"
  printf 'const commands = ["/start"];\n' > "$d/bot/index.mjs"
  git -C "$d" init -q
done
cp "$acc/checklist.json" "$af/checklist.json"
echo '{"id":"noop","outcome":"x","constraints":["c"],"verify":["true"],"budgetUsd":0.1}' > "$af/q/001.json"
cp "$af/q/001.json" "$af/ro/q/001.json"
out=$(node layers/2-agents/noodle-run.mjs --queue "$af/q" --repo "$af/repo" --out "$af/out" --acceptance --acceptance-checklist "$af/checklist.json" --acceptance-rounds 1 --apply 2>&1); code=$?
if [ "$code" -ne 0 ] && [ -f "$af/out/followup-acceptance-1.json" ] && echo "$out" | grep -qF "ACCEPTANCE FOLLOW-UP ticket followup-acceptance-1 written" && grep -qF "compose-bot" "$af/out/followup-acceptance-1.json"; then
  echo "  CAUGHT mutant missing-acceptance-followup exit=$code: followup-acceptance-1.json written for compose-bot"
else
  echo "  SURVIVED mutant missing-acceptance-followup exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi
out=$(node layers/2-agents/noodle-run.mjs --queue "$af/ro/q" --repo "$af/ro/repo" --out "$af/ro/out" --acceptance --acceptance-checklist "$af/checklist.json" --acceptance-rounds 1 2>&1); code=$?
if [ "$code" -ne 0 ] && [ ! -f "$af/ro/out/followup-acceptance-1.json" ]; then
  echo "  PASS without --apply a failed acceptance writes no follow-up and exits $code"
else
  echo "  FAIL follow-up ran without --apply exit=$code"; fail=1
fi
echo "--- Mutant (codex): codex args use --full-auto or lose --json / model; codex usage not estimated ---"
if (cd noodle && "$GO_BIN" test ./dispatcher -run 'TestBuildPodmanArgsCodex|TestCodexCostFromTokensIsEstimated' -count=1 >/dev/null 2>&1) && (cd noodle && "$GO_BIN" test . -run TestExtractAgentTextCodex -count=1 >/dev/null 2>&1); then
  echo "  CAUGHT mutant codex-args: codex exec --json with model per role, tokens -> estimated USD, final agent message extracted"
else
  echo "  SURVIVED mutant codex-args"; fail=1
fi

echo "--- Check (codex): --provider codex runs the worker on gpt-6.2-sol (ledger model) ---"
cm="$tmp/codex-model"
mkdir -p "$cm/bin" "$cm/repo"
# podman is faked, no real model call.
sed 's/const ci = args.indexOf("claude");/const ci = args.includes("codex") ? args.indexOf("codex") : args.indexOf("claude");/' layers/2-agents/prove-forks.mjs > "$cm/bin/podman"
chmod +x "$cm/bin/podman"
echo base > "$cm/repo/base.txt"
git -C "$cm/repo" init -q -b main && git -C "$cm/repo" add -A && git -C "$cm/repo" -c user.name=t -c user.email=t@t commit -q -m base
echo '{"forks":[{"ok":true,"lines":1}]}' > "$cm/scenario.json"
: > "$cm/events.jsonl"
echo '{"id":"codex-model","outcome":"Write result.txt","constraints":["minimal"],"verify":["grep -qx good result.txt"],"budgetUsd":0.5}' > "$cm/ticket.json"
codex_worker_model() {
  rm -f "$1/ledger.jsonl"
  PATH="$1/bin:$PATH" SF_FIXTURE="$1" SF_GATE_CMD='grep -qx good "$SF_WORKTREE_PATH/result.txt"' \
    node "$2/layers/2-agents/noodle-run.mjs" --mode run --provider codex --repo "$1/repo" --ticket "$1/ticket.json" \
    --ledger "$1/ledger.jsonl" --budget-usd 5 --out "$1/out" --apply > "$1/run.log" 2>&1
  node -e 'const fs=require("fs");const rows=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean).map(JSON.parse);const w=rows.filter(r=>r.role==="execute");console.log(w.map(r=>r.cli+":"+r.model).join(","))' "$1/ledger.jsonl" 2>/dev/null
}
# The driver points SF_FACTORY_DIR at its own factory root, so stage a placeholder there
# only when no codex auth exists, and remove exactly what was staged.
cm_staged=0
if [ ! -e secrets/codex/auth.json ]; then
  mkdir -p secrets/codex && echo '{}' > secrets/codex/auth.json && cm_staged=1
fi
got=$(codex_worker_model "$cm" "$PWD")
if [ "$cm_staged" = 1 ]; then rm -f secrets/codex/auth.json && rmdir secrets/codex secrets 2>/dev/null; fi
if [ "$got" = "codex:gpt-6.2-sol" ]; then
  echo "  PASS codex worker model: $got"
else
  echo "  FAIL codex worker model: got '$got', expected codex:gpt-6.2-sol"; fail=1
fi
mm="$cm/mutant"
mkdir -p "$mm/layers"
cp -a layers/2-agents "$mm/layers/2-agents"
ln -s "$PWD/bin" "$mm/bin"
ln -s "$PWD/noodle" "$mm/noodle"
mkdir -p "$mm/secrets/codex"
echo '{}' > "$mm/secrets/codex/auth.json"
sed -i 's/codex: { lead: "gpt-6.2-sol", worker: "gpt-6.2-sol"/codex: { lead: "gpt-6.2-sol", worker: "gpt-6-luna"/' "$mm/layers/2-agents/noodle-run.mjs"
got_m=$(codex_worker_model "$cm" "$mm")
if [ "$got_m" != "codex:gpt-6.2-sol" ] && [ -n "$got_m" ]; then
  echo "  CAUGHT mutant codex-worker-model-luna: worker ledger model $got_m"
else
  echo "  SURVIVED mutant codex-worker-model-luna: got '$got_m'"; fail=1
fi

echo "--- Mutant (codex): codex auth not staged still spawns a container ---"
if (cd noodle && "$GO_BIN" test ./dispatcher -run 'TestCodexWithoutStagedAuthRefusesSpawn|TestCodexDispatchRecordsEstimatedLedgerRow' -count=1 >/dev/null 2>&1); then
  echo "  CAUGHT mutant codex-auth-missing: dispatch refused before spawn, reservation released; codex run records tokens + estimated"
else
  echo "  SURVIVED mutant codex-auth-missing"; fail=1
fi

echo "--- Mutant (codex): --provider codex ignored by the driver (single worker and --forks 2) ---"
# These mutants observe "codex auth not staged", so they need no staged provider auth.
# verify:clean refreshes secrets/ before prove-2; hide it for these mutants and restore it after.
if [ -d secrets ]; then
  prove_auth_hidden="$tmp/provider-auth-hidden"
  mv secrets "$prove_auth_hidden"
fi
cx="$tmp/codex-provider"
mkdir -p "$cx"
for forks in 1 2; do
  out=$(node layers/2-agents/noodle-run.mjs --mode demo --provider codex --ticket layers/2-agents/tickets/001-counter-reset.json --forks "$forks" --ledger "$cx/ledger-$forks.jsonl" --out "$cx/out-$forks" 2>&1); code=$?
  if [ "$code" -ne 0 ] && echo "$out" | grep -qF "provider auth missing: codex auth not staged"; then
    echo "  CAUGHT mutant provider-override-ignored --forks $forks exit=$code: $(echo "$out" | grep -F 'codex auth not staged' | head -n 1)"
  else
    echo "  SURVIVED mutant provider-override-ignored --forks $forks exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
  fi
done
out=$(node layers/2-agents/noodle-run.mjs --mode check --provider bogus --out "$cx/bogus" 2>&1); code=$?
if [ "$code" -ne 0 ] && echo "$out" | grep -qF "Unknown --provider: bogus"; then
  echo "  CAUGHT mutant unknown-provider exit=$code"
else
  echo "  SURVIVED mutant unknown-provider exit=$code"; fail=1
fi

echo "--- Mutant (review-provider): --review-provider overrides --provider for blind review ---"
out=$(node layers/2-agents/noodle-run.mjs --mode check --review-provider bogus --out "$cx/bogus-rp" 2>&1); code=$?
if [ "$code" -ne 0 ] && echo "$out" | grep -qF "Unknown --review-provider: bogus"; then
  echo "  CAUGHT mutant unknown-review-provider exit=$code"
else
  echo "  SURVIVED mutant unknown-review-provider exit=$code"; fail=1
fi
rp_repo="$cx/rp-repo"
mkdir -p "$rp_repo"
printf '{"id":"t-rp","outcome":"noop","constraints":["noop"],"verify":["true"],"budgetUsd":0.5}\n' > "$cx/t-rp.json"
out=$(SF_FACTORY_DIR="$PWD" node layers/2-agents/noodle-run.mjs --mode check --repo "$rp_repo" --provider codex --review --review-provider claude --review-model claude-opus-5-5 --ticket "$cx/t-rp.json" --ledger "$cx/ledger-rp.jsonl" --out "$cx/out-rp" 2>&1); code=$?
if [ "$code" -ne 0 ] && ! echo "$out" | grep -qF "codex auth not staged" && grep -qF '"cli":"claude"' "$cx/ledger-rp.jsonl" && grep -qF '"model":"claude-opus-5-5"' "$cx/ledger-rp.jsonl"; then
  echo "  CAUGHT mutant review-provider-claude-override exit=$code (ledger recorded claude / claude-opus-5-5)"
else
  echo "  SURVIVED mutant review-provider-claude-override exit=$code"; echo "$out" | sed 's/^/    /'; cat "$cx/ledger-rp.jsonl" 2>/dev/null | sed 's/^/    /'; fail=1
fi
out=$(SF_FACTORY_DIR="$PWD" node layers/2-agents/noodle-run.mjs --mode check --repo "$rp_repo" --provider claude --review --review-provider codex --ticket "$cx/t-rp.json" --ledger "$cx/ledger-rp2.jsonl" --out "$cx/out-rp2" 2>&1); code=$?
if [ "$code" -ne 0 ] && echo "$out" | grep -qF "provider auth missing: codex auth not staged"; then
  echo "  CAUGHT mutant review-provider-codex-override exit=$code: $(echo "$out" | grep -F 'codex auth not staged' | head -n 1)"
else
  echo "  SURVIVED mutant review-provider-codex-override exit=$code"; echo "$out" | sed 's/^/    /'; fail=1
fi
restore_provider_auth


echo "--- Mutant (PR #7): gate timeout enforced when verify command exceeds --gate-timeout-ms ---"
tm="$tmp/gate-timeout"
mkdir -p "$tm/repo"
out=$(node layers/2-agents/noodle-gate.mjs --repo "$tm/repo" --worktree "$tm/repo" --ticket t-timeout --out "$tm/out" --gate-timeout-ms 1500 --verify "sleep 10" 2>&1); code=$?
if [ "$code" -ne 0 ] && echo "$out" | grep -qF "GATE TIMED OUT"; then
  echo "  CAUGHT mutant gate-timeout exit=$code: $(echo "$out" | grep -F "GATE TIMED OUT" | head -n 1)"
else
  echo "  SURVIVED mutant gate-timeout exit=$code"; echo "$out" | sed "s/^/    /"; fail=1
fi

echo "--- Mutant (PR #8 review): noodle-run passes --gate-timeout-ms to the gate it runs itself ---"
td="$tmp/driver-gate-timeout"
mkdir -p "$td/repo"
printf '{"id":"t-drv-timeout","outcome":"x","constraints":["c"],"verify":["sleep 4"],"budgetUsd":0.1}\n' > "$td/ticket.json"
out=$(node layers/2-agents/noodle-run.mjs --mode check --repo "$td/repo" --ticket "$td/ticket.json" --out "$td/out" --gate-timeout-ms 1500 2>&1); code=$?
if [ "$code" -ne 0 ] && echo "$out" | grep -qF "GATE TIMED OUT after 1500ms"; then
  echo "  CAUGHT mutant driver-gate-timeout exit=$code"
else
  echo "  SURVIVED mutant driver-gate-timeout exit=$code"; echo "$out" | sed "s/^/    /"; fail=1
fi

echo "--- Mutant (PR #7): acceptance command check passes on exit 0 and fails on exit 1 ---"
ac="$tmp/acc-cmd"
mkdir -p "$ac/repo"
printf '{"items":[{"id":"cmd-ok","type":"command","run":"exit 0","expect":"exit 0"}]}\n' > "$ac/pass.json"
printf '{"items":[{"id":"cmd-bad","type":"command","run":"exit 1","expect":"exit 0"}]}\n' > "$ac/fail.json"
out_ok=$(node layers/2-agents/acceptance.mjs --repo "$ac/repo" --checklist "$ac/pass.json" 2>&1); code_ok=$?
out_bad=$(node layers/2-agents/acceptance.mjs --repo "$ac/repo" --checklist "$ac/fail.json" 2>&1); code_bad=$?
if [ "$code_ok" -eq 0 ] && [ "$code_bad" -ne 0 ] && echo "$out_bad" | grep -qF "FAIL cmd-bad [command]"; then
  echo "  CAUGHT mutant acceptance-command: pass=0 fail=$code_bad"
else
  echo "  SURVIVED mutant acceptance-command ok=$code_ok bad=$code_bad"; echo "$out_ok"; echo "$out_bad"; fail=1
fi

echo "--- Mutant (PR #7): sf-publish refuses --force, --merge, main, and base branch; dry-run works ---"
sp="$tmp/sf-pub"
mkdir -p "$sp/repo"
git -C "$sp/repo" init -q -b feature-base
git -C "$sp/repo" config user.email test@example.com && git -C "$sp/repo" config user.name test
echo a > "$sp/repo/a.txt" && git -C "$sp/repo" add a.txt && git -C "$sp/repo" commit -q -m init
git -C "$sp/repo" checkout -q -b sf/001-fix
echo b > "$sp/repo/b.txt" && git -C "$sp/repo" add b.txt && git -C "$sp/repo" commit -q -m fix
echo "PASS  types  1s  ok" > "$sp/verify.txt"
pub_ok=1
./bin/sf-publish --repo "$sp/repo" --branch sf/001-fix --base feature-base --title "t" --force --dry-run >/dev/null 2>&1 && pub_ok=0
./bin/sf-publish --repo "$sp/repo" --branch sf/001-fix --base feature-base --title "t" --merge --dry-run >/dev/null 2>&1 && pub_ok=0
./bin/sf-publish --repo "$sp/repo" --branch main --base feature-base --title "t" --dry-run >/dev/null 2>&1 && pub_ok=0
./bin/sf-publish --repo "$sp/repo" --branch feature-base --base feature-base --title "t" --dry-run >/dev/null 2>&1 && pub_ok=0
dry=$(./bin/sf-publish --repo "$sp/repo" --branch sf/001-fix --base feature-base --title "fix(x): test" --verify-table "$sp/verify.txt" --dry-run 2>&1); dcode=$?
if [ "$pub_ok" -eq 1 ] && [ "$dcode" -eq 0 ] && echo "$dry" | grep -qF "DRY-RUN PUSH:" && echo "$dry" | grep -qF "PASS  types"; then
  echo "  CAUGHT mutant sf-publish: refused force/merge/main/base and dry-run succeeded"
else
  echo "  SURVIVED mutant sf-publish pub_ok=$pub_ok dcode=$dcode"; echo "$dry" | sed "s/^/    /"; fail=1
fi

echo "--- Mutant (PR #7): --resume skips completed tickets in queue-state.json & sf-questions lists pending ---"
rs="$tmp/resume-test"
mkdir -p "$rs/repo" "$rs/q" "$rs/out/parked/003-stuck"
printf '{"id":"001-done","outcome":"a","constraints":["c"],"verify":["echo RAN-001 && exit 1"],"budgetUsd":0.1}\n' > "$rs/q/001-done.json"
printf '{"id":"002-next","outcome":"b","constraints":["c"],"verify":["true"],"budgetUsd":0.1}\n' > "$rs/q/002-next.json"
printf '{"completed":["001-done"]}\n' > "$rs/out/queue-state.json"
printf '# Questions\n- Keep full consent text or shorten?\n' > "$rs/out/questions.md"
printf '# Parked\nreason: need_owner_answer\nWaiting on consent wording.\n' > "$rs/out/parked/003-stuck/NOTES.md"
out=$(node layers/2-agents/noodle-run.mjs --queue "$rs/q" --repo "$rs/repo" --out "$rs/out" --resume --mode check 2>&1); code=$?
qout=$(./bin/sf-questions --out "$rs/out" --json 2>&1); qcode=$?
if [ "$code" -eq 0 ] && echo "$out" | grep -qF "RESUME: skipping already-completed tickets: 001-done" && ! echo "$out" | grep -qF "RAN-001" && [ "$qcode" -eq 0 ] && echo "$qout" | grep -qF "Keep full consent text" && echo "$qout" | grep -qF "003-stuck"; then
  echo "  CAUGHT mutant resume-and-questions: 001-done skipped, 002-next ran, sf-questions listed both sources"
else
  echo "  SURVIVED mutant resume-and-questions code=$code qcode=$qcode"; echo "$out" | sed "s/^/    /"; echo "$qout" | sed "s/^/    /"; fail=1
fi

echo "--- Mutant (PR #7): multi-pass blind review catches a single failing pass among 4 passes ---"
mp="$tmp/multipass"
mkdir -p "$mp/repo" "$mp/pass-dir" "$mp/fail-dir"
for p in bugs-privacy structure comments adversary; do
  printf '%s\n' '{"findings":[]}' > "$mp/pass-dir/$p.txt"
  printf '%s\n' '{"findings":[]}' > "$mp/fail-dir/$p.txt"
done
printf '%s\n' '{"findings":[{"category":"correctness","severity":"high","file":"app.js","line":1,"message":"adversary proved crash on empty input"}]}' > "$mp/fail-dir/adversary.txt"
out_p=$(node layers/2-agents/noodle-gate.mjs --repo "$mp/repo" --worktree "$mp/repo" --ticket t-mp-ok --out "$mp/out-ok" --verify "true" --review-passes handoff --review-file "$mp/pass-dir" 2>&1); cp_ok=$?
out_f=$(node layers/2-agents/noodle-gate.mjs --repo "$mp/repo" --worktree "$mp/repo" --ticket t-mp-fail --out "$mp/out-fail" --verify "true" --review-passes handoff --review-file "$mp/fail-dir" 2>&1); cp_fail=$?
if [ "$cp_ok" -eq 0 ] && [ "$cp_fail" -ne 0 ] && echo "$out_f" | grep -qF "blind-review (adversary):" && echo "$out_f" | grep -qF "adversary proved crash"; then
  echo "  CAUGHT mutant multi-pass-review: 4/4 PASS passed, 3/4 PASS + adversary FAIL blocked"
else
  echo "  SURVIVED mutant multi-pass-review ok=$cp_ok fail=$cp_fail"; echo "$out_p" | sed "s/^/    /"; echo "$out_f" | sed "s/^/    /"; fail=1
fi
echo "--- Check: optional parallel worker forks (deterministic fixtures) ---"
node layers/2-agents/prove-forks.mjs || fail=1
echo "--- Check: structured review findings, policy thresholds & calibration fixtures ---"
node layers/2-agents/prove-review-calibration.mjs || fail=1
echo "--- Check: call-site context extraction & SCOPE_ESCALATION owner round-trip ---"
node layers/2-agents/prove-callsites-escalation.mjs || fail=1
echo "--- Check: owner-answer per-ticket re-plan & idempotent --resume ---"
node layers/2-agents/prove-owner-replan.mjs || fail=1
echo "--- Check: verify:clean retries npm ci only on registry network errors ---"
sh layers/2-agents/prove-npm-ci-retry.sh || fail=1

echo "--- Check: verify command that ran zero tests fails the gate ---"
node layers/2-agents/prove-zero-tests.mjs || fail=1

echo "--- Check: ledger reservations are charged once, limits cannot be raised, fork claim is exclusive ---"
node layers/2-agents/prove-ledger-hardening.mjs || fail=1
node layers/2-agents/prove-agent-wrappers.mjs || fail=1

echo "--- Check: retries stop before ticket and run budget caps, budget refusal reason ---"
node layers/2-agents/prove-budget-stop.mjs || fail=1

echo "--- Check: Codex cached input billed below the input rate ---"
sh layers/2-agents/prove-codex-cached-cost.sh || fail=1

echo "--- Check: gate step output kept per attempt ---"
sh layers/2-agents/prove-gate-logs.sh || fail=1

echo "--- Check: merge --into target branch leaves the main clone untouched (other branch, detached HEAD, dirty; single and forks paths) ---"
node layers/2-agents/prove-merge-target.mjs || fail=1

# Isolated regression checks for fast mode; silent on success to preserve full-mode output.
if ! sh "$prove_root/layers/2-agents/prove-fast.sh" "$tmp" > "$tmp/prove-fast.log" 2>&1; then
  cat "$tmp/prove-fast.log"
  echo "  FAIL fast-mode regression checks"; fail=1
fi

# Final result of prove-2
if [ "$fail" -eq 0 ]; then
  if [ "$prove_mode" = full ]; then printf '%s\n' "$prove_initial_fingerprint" > "$prove_stamp_file" 2>/dev/null || true; fi
  echo "prove-2: ALL MUTANTS CAUGHT"
else
  rm -f "$prove_stamp_file"
  echo "prove-2: FAIL"; exit 1
fi
