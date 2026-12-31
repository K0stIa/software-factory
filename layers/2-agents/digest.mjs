import fs from "node:fs";
import path from "node:path";

function readJsonSafe(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function readLedgerCents(ledgerPath) {
  const byTicket = new Map();
  let totalUsd = 0;
  if (!ledgerPath || !fs.existsSync(ledgerPath)) return { byTicket, totalCents: 0, totalUsd: 0 };
  const lines = fs.readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean);
  for (const line of lines) {
    try {
      const e = JSON.parse(line);
      if (e.status === "released") continue;
      const usd = Number(e.actualUsd ?? e.costUsd ?? e.estUsd ?? 0);
      if (!Number.isFinite(usd) || usd <= 0) continue;
      totalUsd += usd;
      if (e.ticketId) {
        byTicket.set(e.ticketId, (byTicket.get(e.ticketId) || 0) + usd);
      }
    } catch {}
  }
  const byTicketCents = {};
  for (const [k, v] of byTicket.entries()) byTicketCents[k] = Math.round(v * 100);
  return { byTicket: byTicketCents, totalCents: Math.round(totalUsd * 100), totalUsd };
}

/**
 * Build a <=25-line morning review digest from outDir + ledger.
 */
export function buildDigest({ outDir, ledgerPath = null, maxLines = 25 }) {
  const absOut = path.resolve(outDir);
  const summary = readJsonSafe(path.join(absOut, "queue-summary.json")) || { total: 0, done: [], failed: [], parked: [], blocked: [] };
  const costs = readLedgerCents(ledgerPath);

  const readyItems = (summary.done || []).map((id) => {
    const r = readJsonSafe(path.join(absOut, id, "result.json")) || {};
    const stats = r.diffStats || { added: 0, removed: 0, total: 0 };
    return {
      id,
      branch: r.branch || null,
      commitSha: r.commitSha || null,
      added: stats.added || 0,
      removed: stats.removed || 0,
      totalLines: stats.total || 0,
      cents: costs.byTicket[id] || 0,
      ...(r.forks && r.forks.winner ? { winner: r.forks.winner, forks: r.forks.forks.length } : {}),
    };
  }).sort((a, b) => b.totalLines - a.totalLines);

  const parkedIds = Array.from(new Set([...(summary.failed || []), ...(summary.parked || []), ...(summary.blocked || [])]));
  const parkedItems = parkedIds.map((id) => {
    const notesPath = path.join(absOut, "parked", id, "NOTES.md");
    let reason = "parked";
    if (fs.existsSync(notesPath)) {
      const txt = fs.readFileSync(notesPath, "utf8");
      const m = /^- Failure: (.+)$/m.exec(txt) || /^- Reason: (.+)$/m.exec(txt);
      if (m) reason = m[1].trim();
    }
    return { id, reason: reason.slice(0, 100), cents: costs.byTicket[id] || 0 };
  });

  const qPath = path.join(absOut, "questions.md");
  const decisions = fs.existsSync(qPath)
    ? fs.readFileSync(qPath, "utf8").split("\n").map((s) => s.trim()).filter(Boolean)
    : [];

  const lines = [];
  lines.push(
    "# Morning Digest — done=" + readyItems.length +
    " parked=" + parkedItems.length +
    " total=$" + costs.totalUsd.toFixed(2) + " (" + costs.totalCents + "c)"
  );

  if (decisions.length > 0) {
    lines.push("## Decisions (" + decisions.length + ")");
    for (const d of decisions.slice(0, 5)) lines.push(d.slice(0, 140));
  }

  lines.push("## Ready (biggest diff first)");
  if (readyItems.length === 0) {
    lines.push("- (none)");
  } else {
    for (const it of readyItems) {
      const ref = it.branch ? " [" + it.branch + "]" : (it.commitSha ? " @" + it.commitSha : "");
      lines.push("- " + it.id + ref + ": +" + it.added + "/-" + it.removed + " (" + it.cents + "c)" + (it.winner ? "; winner " + it.winner + " of " + it.forks : ""));
    }
  }

  if (parkedItems.length > 0) {
    lines.push("## Parked / Failed");
    for (const p of parkedItems) {
      lines.push("- " + p.id + " (" + p.cents + "c): " + p.reason);
    }
  }

  let finalLines = lines;
  if (finalLines.length > maxLines) {
    const omitted = finalLines.length - (maxLines - 1);
    finalLines = [...finalLines.slice(0, maxLines - 1), "... (+" + omitted + " more lines in morning-digest.json)"];
  }

  const markdown = finalLines.join("\n") + "\n";
  const data = {
    generatedAt: new Date().toISOString(),
    totals: {
      done: readyItems.length,
      parked: parkedItems.length,
      totalUsd: Number(costs.totalUsd.toFixed(4)),
      totalCents: costs.totalCents,
    },
    decisions,
    ready: readyItems,
    parked: parkedItems,
    lineCount: finalLines.length,
  };

  fs.mkdirSync(absOut, { recursive: true });
  fs.writeFileSync(path.join(absOut, "morning-digest.md"), markdown);
  fs.writeFileSync(path.join(absOut, "morning-digest.json"), JSON.stringify(data, null, 2) + "\n");
  return { markdown, data };
}

if (import.meta.url === "file://" + process.argv[1]) {
  let outDir = "evidence/layer2";
  let ledgerPath = null;
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === "--out") outDir = process.argv[++i];
    else if (process.argv[i] === "--ledger") ledgerPath = process.argv[++i];
  }
  const { markdown } = buildDigest({ outDir, ledgerPath });
  process.stdout.write(markdown);
}
