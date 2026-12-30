#!/usr/bin/env node
// Lead planning: deterministic validator for the ticket DAG the lead writes from SPEC.md.
// Checks: ticket schema, unique ids, known dependencies, acyclic DAG,
// budget sum <= remaining cap, and coverage of every acceptance checklist item.
import fs from "node:fs";

const REQUIRED_FIELDS = ["id", "outcome", "constraints", "verify", "budgetUsd"];

function validateTicket(ticket) {
  if (!ticket || typeof ticket !== "object") throw new Error("ticket must be an object");
  for (const f of REQUIRED_FIELDS) {
    if (ticket[f] === undefined || ticket[f] === null || ticket[f] === "") throw new Error("Ticket missing required field: " + f);
  }
  if (typeof ticket.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(ticket.id)) throw new Error("Ticket id must be a simple slug");
  if (!Array.isArray(ticket.constraints) || ticket.constraints.length === 0) throw new Error("Ticket constraints must be a non-empty array");
  if (!Array.isArray(ticket.verify) || ticket.verify.length === 0) throw new Error("Ticket verify must be a non-empty array");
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
