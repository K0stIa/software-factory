import { readFileSync, statSync } from "node:fs";
import { parseArgs } from "node:util";

function fail(message) {
  throw Object.assign(new Error(message), { inputError: true });
}

function validRepo(repo) {
  if (/\s/.test(repo)) return false;
  const short = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repo);
  if (short) return short.slice(1).every((part) => part !== "." && part !== "..");
  if (/^[A-Za-z0-9_.-]+@[A-Za-z0-9.-]+:[^/\s]\S*$/.test(repo)) return true;
  try {
    const url = new URL(repo);
    if (url.protocol === "file:") return url.pathname.length > 1;
    return ["https:", "http:", "ssh:", "git:"].includes(url.protocol)
      && url.hostname !== "" && url.pathname.length > 1;
  } catch {
    return false;
  }
}

function hasCredentials(repo) {
  try {
    const url = new URL(repo);
    return url.password !== "" || (url.protocol !== "ssh:" && url.username !== "");
  } catch {
    return false;
  }
}

// True for main and its aliases (origin/main, refs/heads/main, fullwidth letters, hidden spaces).
export function isMainBase(base) {
  const normalizedBase = base.normalize("NFKC").replace(/\s/gu, "").toLowerCase();
  return normalizedBase === "main" || normalizedBase.endsWith("/main");
}

export function brief(args) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      tokens: true,
      options: {
        repo: { type: "string" },
        base: { type: "string" },
        scope: { type: "string" },
      },
    });
  } catch (error) {
    fail(error.message);
  }
  const { values: { repo, base, scope }, positionals, tokens } = parsed;
  if (positionals.length !== 1 || !positionals[0]) fail("expected exactly one SPEC file");

  const seen = new Set();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) fail(`--${token.name} was given more than once`);
    seen.add(token.name);
  }

  const params = { repo, base, scope };
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined || value.trim() === "") fail(`missing required option --${name}`);
    if (/[\x00-\x1f\x7f]/.test(value)) fail(`--${name} contains control characters`);
  }
  if (hasCredentials(repo)) fail("--repo must not contain credentials");
  if (!validRepo(repo)) fail(`invalid --repo${repo.includes("@") ? "" : ": " + repo} (expected owner/name or a repository URL)`);

  if (isMainBase(base)) fail("--base main is forbidden; use a feature branch as the base");
  if (/[\s~^:?*[\\`]/.test(base) || base.startsWith("-") || base.startsWith("/")
      || base.endsWith("/") || base.endsWith(".") || base.includes("..")
      || base.includes("//") || base.includes("@{")
      || base.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))) {
    fail(`invalid --base branch: ${base}`);
  }

  const path = positionals[0];
  let spec;
  try {
    if (!statSync(path).isFile()) fail(`SPEC is not a regular file: ${path}`);
    spec = readFileSync(path);
  } catch (error) {
    if (error.inputError) throw error;
    fail(`cannot read SPEC file ${path}: ${error.code || error.message}`);
  }
  if (spec.toString("utf8").trim() === "") fail(`SPEC file is empty: ${path}`);

  const policy = readFileSync(new URL("./policy.md", import.meta.url), "utf8")
    .replace(/\{(repo|base|scope)\}/g, (_, name) => params[name]);

  // Lessons live in this factory checkout. A missing or empty file fails the brief (fail-closed):
  // a Project brief without the lessons would silently drop them.
  const lessonsPath = new URL("../../../docs/LESSONS.md", import.meta.url);
  let lessons;
  try {
    if (!statSync(lessonsPath).isFile()) fail("docs/LESSONS.md is not a regular file");
    lessons = readFileSync(lessonsPath, "utf8");
  } catch (error) {
    if (error.inputError) throw error;
    fail(`cannot read docs/LESSONS.md: ${error.code || error.message}`);
  }
  if (lessons.trim() === "") fail("docs/LESSONS.md is empty");

  return Buffer.concat([Buffer.from(policy.trimEnd() + "\n\n=== LESSONS ===\n" + lessons.trimEnd() + "\n\n=== SPEC ===\n"), spec]);
}
