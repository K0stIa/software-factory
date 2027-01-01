#!/usr/bin/env node
// factory report: gate status of one PR on its current head.
// Usage: factory report <owner/name> <pr-number> [--sensitivity-json <file>] [--ledger <file>] [--ticket <id>]
// Prints JSON and a text summary. The line "готово до мержу: PR #N head <sha>" appears only when
// checks, ARCH and sensitivity are PASS on the same head (and verifier, if a verifier verdict exists).
// Exit 0 ready, 1 not ready, 2 bad arguments or gh failure.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readLedger, spendForTicket, DEFAULT_LEDGER } from "../2-agents/ledger.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function gh(args) {
  const r = spawnSync("gh", args, { encoding: "utf8", timeout: 120000 });
  if (r.status !== 0) throw Object.assign(new Error("gh " + args.join(" ") + " failed: " + (r.stderr || "").trim()), { inputError: true });
  return JSON.parse(r.stdout);
}

// Latest verdict whose sha is a prefix of the head counts; verdicts on other shas are reported but ignored.
function verdictFromComments(entries, label, head) {
  const re = new RegExp("^\\s*" + label + "\\s+`?([0-9a-f]{7,40})`?\\s+(PASS|FAIL)\\b", "gm");
  const found = [];
  for (const e of [...entries].sort((a, b) => Date.parse(a.at ?? 0) - Date.parse(b.at ?? 0))) {
    for (const m of (e.body ?? "").matchAll(re)) found.push({ sha: m[1], verdict: m[2] });
  }
  const onHead = found.filter((v) => head.startsWith(v.sha));
  if (onHead.length > 0) return { status: onHead[onHead.length - 1].verdict, sha: onHead[onHead.length - 1].sha };
  if (found.length > 0) return { status: "STALE", sha: null, note: "only verdicts on other shas: " + found.map((v) => v.sha + " " + v.verdict).join(", ") };
  return { status: "MISSING", sha: null };
}

function checksStatus(rollup) {
  if (!rollup || rollup.length === 0) return { status: "NONE", checks: [] };
  const checks = rollup.map((c) => ({ name: c.name ?? c.context, result: c.conclusion ?? c.state ?? "PENDING" }));
  const bad = checks.filter((c) => !["SUCCESS", "SKIPPED", "NEUTRAL"].includes(c.result));
  return { status: bad.length === 0 ? "PASS" : "FAIL", checks };
}

function sensitivity(opts, pr) {
  let data = null;
  let source;
  if (opts["sensitivity-json"]) {
    if (!existsSync(opts["sensitivity-json"])) return { status: "MISSING", note: "file not found: " + opts["sensitivity-json"] };
    try {
      data = JSON.parse(readFileSync(opts["sensitivity-json"], "utf8"));
    } catch (e) {
      return { status: "MISSING", note: "cannot read sensitivity JSON " + opts["sensitivity-json"] + ": " + e.message };
    }
    if (!data || typeof data !== "object") return { status: "MISSING", note: "sensitivity JSON is not an object" };
    source = opts["sensitivity-json"];
  } else {
    const script = resolve(here, "test-sensitivity.mjs");
    if (!existsSync(script)) return { status: "MISSING", note: "test-sensitivity.mjs is not on main; pass --sensitivity-json" };
    const url = "https://github.com/" + pr.repo;
    const r = spawnSync(process.execPath, [script, url, pr.head, pr.base], { encoding: "utf8", timeout: 3600000 });
    try {
      data = JSON.parse(r.stdout);
    } catch {
      return { status: "MISSING", note: "test-sensitivity.mjs produced no JSON (exit " + r.status + ")" };
    }
    source = "test-sensitivity.mjs";
  }
  if (data.head !== pr.head) return { status: "MISSING", source, note: "sensitivity result is for head " + data.head + ", PR head is " + pr.head, verdict: data.verdict };
  return { status: data.verdict === "PASS" ? "PASS" : "FAIL", source, mode: data.mode, score: data.score, revertFailed: data.revertFailed };
}

function spend(opts) {
  const ledger = opts.ledger ?? DEFAULT_LEDGER;
  if (!opts.ticket) return { value: "n/a", note: "no --ticket given; ledger rows are keyed by ticket" };
  if (!existsSync(ledger)) return { value: "n/a", note: "ledger not found: " + ledger };
  const linked = readLedger(ledger).some((r) => String(r.ticket ?? "") === opts.ticket || String(r.ticket ?? "").startsWith(opts.ticket + "-"));
  if (!linked) return { value: "n/a", note: "no ledger rows for ticket " + opts.ticket };
  return { value: spendForTicket(ledger, opts.ticket), ticket: opts.ticket, ledger };
}

export async function report(args) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: { "sensitivity-json": { type: "string" }, ledger: { type: "string" }, ticket: { type: "string" } },
    });
  } catch (e) {
    console.error("report: " + e.message);
    return 2;
  }
  const { positionals, values } = parsed;
  if (positionals.length !== 2 || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(positionals[0]) || !/^[1-9][0-9]*$/.test(positionals[1])) {
    console.error("usage: factory report <owner/name> <pr-number> [--sensitivity-json <file>] [--ledger <file>] [--ticket <id>]");
    return 2;
  }
  const [repo, number] = positionals;
  let view;
  try {
    view = gh(["pr", "view", number, "-R", repo, "--json", "headRefOid,baseRefName,state,isDraft,statusCheckRollup,comments,reviews,title"]);
  } catch (e) {
    console.error("report: " + e.message);
    return 2;
  }
  const head = view.headRefOid;
  const entries = [...(view.comments ?? []).map((c) => ({ body: c.body, at: c.createdAt })), ...(view.reviews ?? []).map((r) => ({ body: r.body, at: r.submittedAt }))];
  const pr = { repo, head, base: view.baseRefName };
  const result = {
    repo,
    pr: Number(number),
    title: view.title,
    state: view.state,
    head,
    checks: checksStatus(view.statusCheckRollup),
    arch: verdictFromComments(entries, "ARCH", head),
    verifier: verdictFromComments(entries, "VERIFIER", head),
    sensitivity: sensitivity(values, pr),
    spend: spend(values),
  };
  const missing = [];
  if (view.state !== "OPEN") missing.push("PR state: " + view.state);
  if (view.isDraft) missing.push("PR is a draft");
  if (result.checks.status !== "PASS") missing.push("checks: " + result.checks.status);
  if (result.arch.status !== "PASS") missing.push("ARCH " + head.slice(0, 7) + ": " + result.arch.status + (result.arch.note ? " (" + result.arch.note + ")" : ""));
  if (result.verifier.status === "FAIL" || result.verifier.status === "STALE") missing.push("verifier " + head.slice(0, 7) + ": " + result.verifier.status + (result.verifier.note ? " (" + result.verifier.note + ")" : ""));
  if (result.sensitivity.status !== "PASS") missing.push("sensitivity: " + result.sensitivity.status + (result.sensitivity.note ? " (" + result.sensitivity.note + ")" : ""));
  result.ready = missing.length === 0;
  result.missing = missing;
  console.log(JSON.stringify(result, null, 2));
  const lines = [
    "report: " + repo + " PR #" + number + " head " + head + " (" + view.state + ")",
    "  checks: " + result.checks.status + (result.checks.checks.length ? " [" + result.checks.checks.map((c) => c.name + "=" + c.result).join(", ") + "]" : ""),
    "  ARCH: " + result.arch.status + (result.arch.sha ? " on " + result.arch.sha : "") + (result.arch.note ? " (" + result.arch.note + ")" : ""),
    "  verifier: " + (result.verifier.status === "MISSING" ? "n/a (no verifier verdict)" : result.verifier.status + (result.verifier.note ? " (" + result.verifier.note + ")" : "")),
    "  sensitivity: " + result.sensitivity.status + (result.sensitivity.score !== undefined ? " score=" + result.sensitivity.score + "% mode=" + result.sensitivity.mode : "") + (result.sensitivity.note ? " (" + result.sensitivity.note + ")" : ""),
    "  spend: " + (result.spend.value === "n/a" ? "n/a (" + result.spend.note + ")" : "$" + result.spend.value + " ticket " + result.spend.ticket),
  ];
  if (result.ready) lines.push("готово до мержу: PR #" + number + " head " + head);
  else lines.push("не готово до мержу:", ...missing.map((m) => "  - " + m));
  console.error(lines.join("\n"));
  return result.ready ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(await report(process.argv.slice(2)));
}
