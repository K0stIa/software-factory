#!/usr/bin/env node
// Lead planning: deterministic validator for the ticket DAG the lead writes from SPEC.md.
// Checks: ticket schema, unique ids, known dependencies, acyclic DAG,
// budget sum <= remaining cap, and coverage of every acceptance checklist item.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const REQUIRED_FIELDS = ["id", "outcome", "constraints", "verify", "budgetUsd"];

export function validateTicket(ticket) {
  if (!ticket || typeof ticket !== "object") throw new Error("ticket must be an object");
  for (const f of REQUIRED_FIELDS) {
    if (ticket[f] === undefined || ticket[f] === null || ticket[f] === "") throw new Error("Ticket missing required field: " + f);
  }
  if (typeof ticket.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(ticket.id)) throw new Error("Ticket id must be a simple slug");
  if (!Array.isArray(ticket.constraints) || ticket.constraints.length === 0) throw new Error("Ticket constraints must be a non-empty array");
  if (!Array.isArray(ticket.verify) || ticket.verify.length === 0) throw new Error("Ticket verify must be a non-empty array");
  for (const cmd of ticket.verify) {
    if (typeof cmd !== "string" || !cmd.trim()) throw new Error("Ticket verify commands must be non-empty strings");
    if (/(?:^|\s)--(changed|onlyChanged|changedSince|changed-only|since)(?:\s|=|$)/.test(cmd)) {
      throw new Error("Ticket verify command uses git-diff flag (--changed/--onlyChanged) which silently skips tests in the isolated gate container: " + cmd);
    }
  }
  if (typeof ticket.budgetUsd !== "number" || !Number.isFinite(ticket.budgetUsd) || ticket.budgetUsd <= 0) throw new Error("Ticket budgetUsd must be a positive number");
  if (ticket.dependsOn !== undefined && !Array.isArray(ticket.dependsOn)) throw new Error("Ticket dependsOn must be an array of ticket ids");
  if (ticket.forks !== undefined && (!Number.isInteger(ticket.forks) || ticket.forks < 1)) throw new Error("Ticket forks must be a positive integer");
  if (ticket.covers !== undefined && !Array.isArray(ticket.covers)) throw new Error("Ticket covers must be an array of acceptance item ids");
  return ticket;
}

export function parsePlan(text) {

  const raw = String(text || "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("plan: no JSON object found");
  const obj = JSON.parse(raw.slice(start, end + 1));
  const tickets = Array.isArray(obj) ? obj : obj.tickets;
  if (!Array.isArray(tickets) || tickets.length === 0) throw new Error("plan: tickets must be a non-empty array");
  return tickets;
}

function ticketText(t) {
  const parts = [String(t.outcome || "")];
  if (Array.isArray(t.constraints)) parts.push(...t.constraints.map(String));
  if (Array.isArray(t.verify)) parts.push(...t.verify.map(String));
  if (Array.isArray(t.covers)) parts.push(...t.covers.map(String));
  return parts.join("\n");
}

function mentions(text, needle) {
  if (!needle) return false;
  const esc = String(needle).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("(^|[^A-Za-z0-9_-])" + esc + "($|[^A-Za-z0-9_-])").test(text);
}

export function itemNeedles(item) {
  const needles = [item.id];
  if (item.kind === "compose-service") needles.push(item.service + " service", "service " + item.service);
  if (item.kind === "file" && item.path) needles.push(item.path);
  if (item.kind === "source-includes" && item.text) needles.push(item.text);
  return needles;
}

export function findCycle(tickets) {
  const deps = new Map(tickets.map((t) => [t.id, Array.isArray(t.dependsOn) ? t.dependsOn : []]));
  const state = new Map();
  const stack = [];
  let cycle = null;
  const visit = (id) => {
    if (cycle) return;
    state.set(id, 1);
    stack.push(id);
    for (const d of deps.get(id) || []) {
      if (!deps.has(d)) continue;
      if (state.get(d) === 1) {
        cycle = stack.slice(stack.indexOf(d)).concat(d);
        return;
      }
      if (!state.get(d)) visit(d);
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const t of tickets) if (!state.get(t.id)) visit(t.id);
  return cycle;
}

export function validatePlan(tickets, { checklist, remainingUsd, forks = 1 }) {
  const errors = [];
  const ids = new Set();
  for (const [i, t] of tickets.entries()) {
    try {
      validateTicket(t);
    } catch (err) {
      errors.push("ticket #" + (i + 1) + " (" + (t && t.id) + "): " + err.message);
    }
    if (t && typeof t.id === "string") {
      if (ids.has(t.id)) errors.push("duplicate ticket id: " + t.id);
      ids.add(t.id);
    }
  }
  for (const t of tickets) {
    for (const d of (t && t.dependsOn) || []) {
      if (!ids.has(d)) errors.push("ticket " + t.id + " depends on unknown ticket " + d);
      if (t && d === t.id) errors.push("ticket " + t.id + " depends on itself");
    }
  }
  const cycle = findCycle(tickets.filter((t) => t && typeof t.id === "string"));
  if (cycle) errors.push("dependency cycle: " + cycle.join(" -> "));
  const sum = tickets.reduce((a, t) => a + (t && typeof t.budgetUsd === "number" ? t.budgetUsd * (Number.isInteger(t.forks) && t.forks > 0 ? t.forks : forks) : 0), 0);
  if (Number.isFinite(remainingUsd) && sum > remainingUsd + 1e-9) {
    errors.push("plan budget $" + sum.toFixed(2) + " exceeds remaining cap $" + remainingUsd.toFixed(2));
  }
  const coverage = {};
  const texts = tickets.map((t) => ({ id: t.id, text: ticketText(t) }));
  for (const item of checklist.items) {
    const needles = itemNeedles(item);
    const hit = texts.filter((x) => needles.some((n) => mentions(x.text, n))).map((x) => x.id);
    coverage[item.id] = hit;
    if (hit.length === 0) errors.push("coverage: acceptance item " + item.id + " is not covered by any ticket");
  }
  return { ok: errors.length === 0, errors, coverage, budgetSum: Math.round(sum * 10000) / 10000 };
}


export function parseSingleTicket(text) {
  const raw = String(text || "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("replan: no JSON object found");
  const obj = JSON.parse(raw.slice(start, end + 1));
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    if (obj.ticket && typeof obj.ticket === "object" && !Array.isArray(obj.ticket)) return obj.ticket;
    if (Array.isArray(obj.tickets) && obj.tickets.length === 1) return obj.tickets[0];
    return obj;
  }
  throw new Error("replan: expected a single ticket JSON object");
}

export function validateReplannedTicket(candidate, originalTicket, { remainingUsd = Infinity, forks = 1, knownIds = null, queueTickets = null } = {}) {
  const errors = [];
  try {
    validateTicket(candidate);
  } catch (err) {
    errors.push(err.message);
  }
  if (candidate && typeof candidate === "object") {
    if (originalTicket && candidate.id !== originalTicket.id) {
      errors.push("replanned ticket id must stay " + originalTicket.id + " (got " + candidate.id + ")");
    }
    if (candidate.files !== undefined && (!Array.isArray(candidate.files) || candidate.files.some((f) => typeof f !== "string" || !f.trim()))) {
      errors.push("ticket files must be an array of non-empty strings");
    }
    if (candidate.acceptance !== undefined && (!Array.isArray(candidate.acceptance) || candidate.acceptance.some((a) => typeof a !== "string" || !a.trim()))) {
      errors.push("ticket acceptance must be an array of non-empty strings");
    }
    if (originalTicket && Array.isArray(originalTicket.verify) && originalTicket.verify.length > 0 && Array.isArray(candidate.verify)) {
      const nextVerify = new Set(candidate.verify.map((v) => String(v).trim()));
      for (const cmd of originalTicket.verify) {
        const trimmed = String(cmd).trim();
        if (trimmed && !nextVerify.has(trimmed)) {
          errors.push("replanned ticket dropped original verify command: " + trimmed);
        }
      }
    }
    if (originalTicket && Array.isArray(originalTicket.covers) && originalTicket.covers.length > 0) {
      const nextCovers = new Set(Array.isArray(candidate.covers) ? candidate.covers.map(String) : []);
      for (const item of originalTicket.covers) {
        if (!nextCovers.has(String(item))) {
          errors.push("replanned ticket dropped covered checklist item: " + item);
        }
      }
    }
    if (Array.isArray(candidate.dependsOn) && candidate.dependsOn.includes(candidate.id)) {
      errors.push("ticket cannot depend on itself: " + candidate.id);
    }
    if (knownIds && Array.isArray(candidate.dependsOn)) {
      for (const dep of candidate.dependsOn) {
        if (!knownIds.has(dep)) errors.push("ticket dependsOn unknown id: " + dep);
      }
    }
    if (Array.isArray(queueTickets) && queueTickets.length > 0) {
      const substituted = queueTickets.map((t) => (t.id === candidate.id ? candidate : t));
      const cycle = findCycle(substituted);
      if (cycle) {
        errors.push("replanned ticket introduces dependency cycle: " + cycle.join(" -> "));
      }
    }
    const effectiveForks = Math.max(1, Number(candidate.forks) || Number(forks) || 1);
    if (typeof candidate.budgetUsd === "number" && Number.isFinite(candidate.budgetUsd) && Number.isFinite(remainingUsd)) {
      const effectiveBudget = candidate.budgetUsd * effectiveForks;
      if (effectiveBudget > remainingUsd + 1e-6) {
        errors.push("replanned ticket budget $" + effectiveBudget.toFixed(2) + " exceeds remaining cap $" + remainingUsd.toFixed(2));
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

export function ownerAnswersPath(outDir) {
  return path.join(path.resolve(outDir), "owner-answers.json");
}

export function hashDecision(decision) {
  return crypto.createHash("sha256").update(String(decision || "").trim()).digest("hex");
}

export function loadOwnerAnswers(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return new Map();
  const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const list = Array.isArray(data) ? data : (Array.isArray(data && data.answers) ? data.answers : null);
  if (!list) throw new Error("owner-answers: expected { answers: [...] }");
  const map = new Map();
  for (const item of list) {
    if (!item || typeof item.ticketId !== "string" || !item.ticketId.trim()) continue;
    if (typeof item.decision !== "string" || !item.decision.trim()) continue;
    map.set(item.ticketId.trim(), {
      ticketId: item.ticketId.trim(),
      decision: item.decision.trim(),
      answeredAt: item.answeredAt || null,
    });
  }
  return map;
}

export function saveOwnerAnswer(outDir, { ticketId, decision }) {
  if (typeof ticketId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(ticketId)) {
    throw new Error("Invalid --ticket id: " + ticketId);
  }
  const trimmed = String(decision || "").trim();
  if (!trimmed) throw new Error("Owner answer --text must be non-empty");
  const dir = path.resolve(outDir);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = ownerAnswersPath(dir);
  const map = loadOwnerAnswers(filePath);
  map.set(ticketId, { ticketId, decision: trimmed, answeredAt: new Date().toISOString() });
  const tmp = filePath + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify({ answers: Array.from(map.values()) }, null, 2) + "\n");
  fs.renameSync(tmp, filePath);
  return filePath;
}

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

if (import.meta.url === "file://" + process.argv[1]) {
  try {
    const tickets = parsePlan(fs.readFileSync(arg("--plan"), "utf8"));
    const checklist = JSON.parse(fs.readFileSync(arg("--checklist"), "utf8"));
    const remainingUsd = Number(arg("--remaining-usd", "Infinity"));
    const v = validatePlan(tickets, { checklist, remainingUsd });
    for (const t of tickets) console.log("  TICKET " + t.id + " dependsOn=[" + (t.dependsOn || []).join(",") + "] budget=$" + t.budgetUsd);
    for (const [id, hit] of Object.entries(v.coverage)) console.log("  COVER " + id + " <- " + (hit.join(",") || "NONE"));
    for (const e of v.errors) console.log("  ERROR " + e);
    console.log(v.ok
      ? "PLAN: VALID tickets=" + tickets.length + " budget=$" + v.budgetSum + " coverage=" + Object.keys(v.coverage).length + "/" + checklist.items.length
      : "PLAN: INVALID errors=" + v.errors.length);
    process.exit(v.ok ? 0 : 1);
  } catch (err) {
    console.log("PLAN: INVALID " + err.message);
    process.exit(1);
  }
}
