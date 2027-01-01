#!/usr/bin/env node
// Prepares a Grok Build Project launch for shepherd: brief file, launch parameters, checklist.
// Default mode is manual launch. --api uses the documented Cloud Agents API (POST /v1/projects)
// only when PROJECT_API_KEY is set; otherwise it exits 3. Every prepared launch is recorded in ledger.mjs.
// Usage: node layers/2-agents/project/launch.mjs <SPEC.md> --repo <owner/name|url> --base <branch> --scope <stages>
//        [--brief <brief.md>] [--out <dir>] [--ledger <file>] [--dry-run] [--api]
// Exit 0 prepared, 2 bad input, 3 API unavailable or refused.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { checkBudget, recordRun, DEFAULT_LEDGER } from "../ledger.mjs";

// Same rule as brief.mjs in PR #30; unify after #30 merges.
export function isMainBase(base) {
  const normalized = base.normalize("NFKC").replace(/\s/gu, "").toLowerCase();
  return normalized === "main" || normalized.endsWith("/main");
}

const API_URL = "https://api.cursor.com/v1/projects";

class InputError extends Error {}

function fail(message) {
  throw new InputError(message);
}

function parse(args) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        repo: { type: "string" },
        base: { type: "string" },
        scope: { type: "string" },
        brief: { type: "string" },
        out: { type: "string" },
        ledger: { type: "string" },
        "dry-run": { type: "boolean" },
        api: { type: "boolean" },
      },
    });
  } catch (e) {
    fail(e.message);
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1) fail("expected exactly one SPEC file");
  for (const name of ["repo", "base", "scope"]) {
    if (!values[name] || values[name].trim() === "") fail("missing required option --" + name);
  }
  if (isMainBase(values.base)) fail("--base main is forbidden; use a feature branch as the base");
  const specPath = positionals[0];
  if (!existsSync(specPath) || !statSync(specPath).isFile()) fail("cannot read SPEC file " + specPath);
  const spec = readFileSync(specPath, "utf8");
  if (spec.trim() === "") fail("SPEC file is empty: " + specPath);
  return { values, specPath, spec };
}

// Uses the PR #30 generator when it is present; otherwise writes SPEC with a short header.
async function makeBrief(specPath, spec, { repo, base, scope, brief }) {
  if (brief) {
    if (!existsSync(brief)) fail("brief file not found: " + brief);
    const text = readFileSync(brief, "utf8");
    if (text.trim() === "") fail("brief file is empty: " + brief);
    return { text, source: "file " + brief };
  }
  const generator = new URL("./brief.mjs", import.meta.url);
  if (existsSync(generator)) {
    const { brief: generate } = await import(generator.href);
    return { text: Buffer.from(generate([specPath, "--repo", repo, "--base", base, "--scope", scope])).toString("utf8"), source: "brief.mjs" };
  }
  const header = "Project brief. Repo: " + repo + ". Base branch: " + base + ". Scope: " + scope + ".\n"
    + "The standard policy is added by layers/2-agents/project/brief.mjs (PR #30); pass its output with --brief until then.\n\n=== SPEC ===\n";
  return { text: header + spec, source: "SPEC with header (brief.mjs not on main)" };
}

function repoUrl(repo) {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? "https://github.com/" + repo : repo;
}

function checklist(p, briefPath) {
  return [
    "# Запуск Project: чекліст для shepherd",
    "",
    "Параметри: repo @@REPO@@, base @@BASE@@, scope @@SCOPE@@.",
    "Бриф: @@BRIEF@@ (@@SOURCE@@).",
    "",
    "1. Відкрий Agents Window, у лівій панелі розділ Projects, натисни New Project.",
    "2. Під Workspace вибери @@REPO@@. Під Model залиш типову або вибери потрібну.",
    "3. Натисни Create Project. Project відкриється як чат з координатором.",
    "4. Встав у чат координатора весь вміст @@BRIEF@@. Перевір, що в брифі base = @@BASE@@, а не main.",
    "5. URL агента має вигляд https://cursor.com/agents/bc-<uuid>. Скопіюй його з адресного рядка.",
    "6. Запиши id bc-<uuid> у звіт поруч із рядком ledger role project-launch (ticket @@TICKET@@). Повторно ledger не записуй.",
    "7. Ніколи не мерджити в main. Мердж лише за прямим словом Kostia на конкретний PR.",
    "",
    "Запис ledger: @@RECORDED@@.",
    "",
  ].join("\n")
    .replaceAll("@@REPO@@", "@@BT@@" + p.repo + "@@BT@@")
    .replaceAll("@@BASE@@", "@@BT@@" + p.base + "@@BT@@")
    .replaceAll("@@SCOPE@@", "@@BT@@" + p.scope + "@@BT@@")
    .replaceAll("@@BRIEF@@", "@@BT@@" + briefPath + "@@BT@@")
    .replaceAll("@@SOURCE@@", p.briefSource)
    .replaceAll("@@TICKET@@", "project-" + p.scope)
    .replaceAll("@@RECORDED@@", p.ledgerRecorded ? "зроблено" : "не зроблено (dry-run)")
    .replaceAll("@@BT@@", String.fromCharCode(96));
}

async function launchApi(briefText, values) {
  const key = process.env.PROJECT_API_KEY;
  if (!key) return { ok: false, code: 3, message: "--api: PROJECT_API_KEY is not set; use the manual launch in LAUNCH.md" };
  const body = {
    prompt: { text: briefText },
    name: "factory " + values.repo + " " + values.scope,
    repos: [{ url: repoUrl(values.repo), startingRef: values.base }],
  };
  let res;
  try {
    res = await fetch(process.env.PROJECT_API_URL || API_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return { ok: false, code: 3, message: "--api: request failed: " + (e instanceof Error ? e.message : String(e)) };
  }
  const text = await res.text();
  if (!res.ok) return { ok: false, code: 3, message: "--api: HTTP " + res.status + ": " + text.slice(0, 500) };
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, code: 3, message: "--api: response is not JSON" };
  }
  const id = data?.project?.id ?? null;
  if (!id) return { ok: false, code: 3, message: "--api: response has no project.id" };
  return { ok: true, agentId: id, url: data.project.url ?? null };
}

export async function main(args) {
  try {
    const { values, specPath, spec } = parse(args);
    const brief = await makeBrief(specPath, spec, values);
    if (brief.text.trim() === "") fail("brief is empty");
    const out = resolve(values.out ?? "evidence/project-launch");
    const ledger = values.ledger ?? DEFAULT_LEDGER;
    const dryRun = Boolean(values["dry-run"]);
    const budget = checkBudget(ledger);
    if (!budget.ok) fail("ledger budget check failed: " + (budget.reason ?? "budget exhausted"));

    let api = null;
    if (values.api && !dryRun) {
      api = await launchApi(brief.text, values);
      if (!api.ok) {
        console.error("launch: " + api.message);
        return api.code;
      }
    } else if (values.api && dryRun) {
      api = { ok: true, skipped: "dry-run: API not called", keyPresent: Boolean(process.env.PROJECT_API_KEY) };
    }

    mkdirSync(out, { recursive: true });
    const briefPath = join(out, "brief.md");
    writeFileSync(briefPath, brief.text);

    let ledgerRecorded = false;
    if (!dryRun) {
      recordRun({ cli: "project", model: "project", role: "project-launch", ticket: "project-" + values.scope, tokens: 0, estUsd: 0, exitCode: 0 }, ledger);
      ledgerRecorded = true;
    }
    const plan = {
      mode: values.api ? "api" : "manual",
      dryRun,
      repo: values.repo,
      base: values.base,
      scope: values.scope,
      spec: resolve(specPath),
      brief: briefPath,
      briefSource: brief.source,
      ledger: resolve(ledger),
      ledgerRecorded,
      ledgerCommand: "node layers/2-agents/ledger.mjs --record --cli project --role project-launch --ticket project-" + values.scope + " --est-usd 0 --ledger " + ledger,
      agentId: api?.agentId ?? null,
      agentUrl: api?.url ?? null,
      api: api ? { skipped: api.skipped ?? null, keyPresent: api.keyPresent ?? true } : null,
    };
    writeFileSync(join(out, "launch.json"), JSON.stringify(plan, null, 2) + "\n");
    writeFileSync(join(out, "CHECKLIST.md"), checklist(plan, briefPath));
    console.log(JSON.stringify(plan, null, 2));
    return 0;
  } catch (e) {
    if (e instanceof InputError || e?.inputError) {
      console.error("launch: " + e.message);
      return 2;
    }
    throw e;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(await main(process.argv.slice(2)));
}
