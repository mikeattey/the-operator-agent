// Memory in three scopes, kept as entries in SQLite (not as chat history):
//   prospect  - each person and company: what they said, asked for, revealed, and whether they want to hear from us
//   work      - the system's own work: what was sent, what is open, what was promised (commitments)
//   business  - the owner's decisions and edits, lessons learned. Prices and the offer are NOT here: they live only
//               in the product registry, so there is one source of truth for every shared fact.
// Every entry records its source, its time, who wrote it, and whether a later entry replaced it. An entry can be
// forgotten on request: its content is erased and a tombstone remains, so the record shows that something was
// forgotten, when, and why, without keeping what it said.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Db } from "./db.js";
import type { Agent } from "./registry/schemas.js";

export type Scope = "prospect" | "work" | "business";
export type Kind =
  | "fact"        // something a person told us (budget, stack, team size)
  | "preference"  // how they want to be contacted, tone, timing
  | "request"     // what they asked for
  | "objection"
  | "commitment"  // something we promised; stays open until kept or cancelled, never summarised away
  | "event"       // something that happened (message sent, call booked)
  | "owner_edit"  // the owner changed or rejected something we wrote
  | "lesson";     // what we learned from an outcome

export interface MemoryEntry {
  entry_id: string;
  scope: Scope;
  subject: string;          // person:ines, company:fenwick, business, work
  kind: Kind;
  key: string;              // what the entry is about, e.g. "budget"; a new entry with the same scope+subject+key replaces the old
  value: string | null;     // null once forgotten
  status: "active" | "replaced" | "forgotten";
  source: string;           // message id, trace/run id, "owner", "registry"
  written_by: string;       // agent id or "owner"
  recorded_at: string;
  replaces: string | null;
  replaced_by: string | null;
  forgotten_at: string | null;
  forgotten_reason: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory (
  entry_id TEXT PRIMARY KEY, scope TEXT NOT NULL, subject TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
  value TEXT, status TEXT NOT NULL, source TEXT NOT NULL, written_by TEXT NOT NULL, recorded_at TEXT NOT NULL,
  replaces TEXT, replaced_by TEXT, forgotten_at TEXT, forgotten_reason TEXT);
CREATE INDEX IF NOT EXISTS memory_subject ON memory (scope, subject, status);
`;

/** Values that look like a price must not be stored in prospect or work memory: prices are read from the registry. */
const PRICE = /(\$|USD|EUR|€)\s?\d|\d+\s?(USD|EUR|dollars?)\b/i;

export class ScopeError extends Error {}

export class Memory {
  constructor(private db: Db) { db.sql.exec(SCHEMA); }

  /** Write an entry. If an active entry with the same scope, subject and key exists, the new one replaces it. */
  write(e: { scope: Scope; subject: string; kind: Kind; key: string; value: string; source: string; written_by: string }): MemoryEntry {
    if (!e.value.trim()) throw new Error("empty memory value");
    if (!e.source.trim()) throw new Error("a memory entry needs a source");
    if (e.scope !== "business" && e.kind !== "commitment" && PRICE.test(e.value))
      throw new Error("prices are not kept in memory; they are read from the product registry");
    const now = this.db.now();
    const id = `mem-${createHash("sha256").update(`${e.scope}|${e.subject}|${e.key}|${e.value}|${e.source}|${now}`).digest("hex").slice(0, 12)}`;
    return this.db.tx(() => {
      const prev = this.db.get<{ entry_id: string; value: string; source: string }>(
        "SELECT entry_id, value, source FROM memory WHERE scope=? AND subject=? AND key=? AND status='active'", e.scope, e.subject, e.key);
      // the same write retried (after a crash or a duplicate event) is not a new entry
      if (prev && prev.value === e.value && prev.source === e.source) return this.get(prev.entry_id)!;
      if (prev) this.db.run("UPDATE memory SET status='replaced', replaced_by=? WHERE entry_id=?", id, prev.entry_id);
      this.db.run("INSERT INTO memory VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        id, e.scope, e.subject, e.kind, e.key, e.value, "active", e.source, e.written_by, now, prev?.entry_id ?? null, null, null, null);
      return this.get(id)!;
    });
  }

  get(entryId: string): MemoryEntry | undefined {
    return this.db.get<MemoryEntry>("SELECT * FROM memory WHERE entry_id=?", entryId);
  }

  /** What is true now about a subject: active entries only. */
  current(scope: Scope, subject: string): MemoryEntry[] {
    return this.db.all<MemoryEntry>("SELECT * FROM memory WHERE scope=? AND subject=? AND status='active' ORDER BY recorded_at, entry_id", scope, subject);
  }

  /** Every version of one key, oldest first, including replaced and forgotten entries. */
  history(scope: Scope, subject: string, key: string): MemoryEntry[] {
    return this.db.all<MemoryEntry>("SELECT * FROM memory WHERE scope=? AND subject=? AND key=? ORDER BY recorded_at, entry_id", scope, subject, key);
  }

  /** Open commitments: what we promised and have not yet kept. */
  openCommitments(subject?: string): MemoryEntry[] {
    return subject
      ? this.db.all<MemoryEntry>("SELECT * FROM memory WHERE kind='commitment' AND status='active' AND subject=? ORDER BY recorded_at", subject)
      : this.db.all<MemoryEntry>("SELECT * FROM memory WHERE kind='commitment' AND status='active' ORDER BY recorded_at");
  }

  /** Close a commitment by replacing it with its outcome (kept, cancelled), so the promise and its end both stay on record. */
  closeCommitment(entryId: string, outcome: string, source: string, by: string): MemoryEntry {
    const c = this.get(entryId);
    if (!c || c.kind !== "commitment" || c.status !== "active") throw new Error(`no open commitment ${entryId}`);
    return this.write({ scope: c.scope, subject: c.subject, kind: "event", key: c.key, value: `${outcome}: ${c.value}`, source, written_by: by });
  }

  /** Forget on request: erase the content of every entry about a subject (or one entry), keep tombstones.
   *  An opt-out is not memory to forget: the suppression list (opt_outs) keeps only the person id, so a person
   *  who asks to be forgotten is still never contacted again. */
  forget(target: { subject: string } | { entry_id: string }, reason: string, requestedBy: string): number {
    const now = this.db.now();
    const where = "entry_id" in target ? "entry_id=?" : "subject=?";
    const arg = "entry_id" in target ? target.entry_id : target.subject;
    const r = this.db.run(
      `UPDATE memory SET value=NULL, status='forgotten', forgotten_at=?, forgotten_reason=? WHERE ${where} AND status!='forgotten'`,
      now, `${reason} (requested by ${requestedBy})`, arg);
    return r.changes;
  }

  /** A view limited to what one agent's registry entry allows it to read and write. */
  for(agent: Agent): ScopedMemory { return new ScopedMemory(this, agent); }

  /** Snapshot of memory as it stands, for memory/week-N.json. Forgotten entries appear as tombstones. */
  snapshot(path: string): number {
    const rows = this.db.all<MemoryEntry>("SELECT * FROM memory ORDER BY scope, subject, key, recorded_at");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ taken_at: this.db.now(), entries: rows }, null, 2) + "\n");
    return rows.length;
  }

  /** The prospect file an agent sees: current facts, open commitments first (so a size cut never drops them),
   *  and the opt-out status. Replaced and forgotten entries never enter a context. */
  prospectFile(personId: string, companyId?: string): string {
    const subject = `person:${personId}`;
    const optedOut = this.db.get<{ source_message: string }>("SELECT source_message FROM opt_outs WHERE person_id=?", personId);
    const lines: string[] = [`# ${subject}`];
    lines.push(optedOut ? `OPTED OUT (message ${optedOut.source_message}). Do not contact.` : "Contact allowed.");
    const commitments = [...this.openCommitments(subject), ...(companyId ? this.openCommitments(`company:${companyId}`) : [])];
    if (commitments.length) {
      lines.push("## Open commitments (we promised; keep these)");
      for (const c of commitments) lines.push(`- [${c.entry_id}] ${c.key}: ${c.value} (since ${c.recorded_at.slice(0, 10)}, source ${c.source})`);
    }
    const facts = this.current("prospect", subject).filter(e => e.kind !== "commitment");
    if (facts.length) {
      lines.push("## What we know");
      for (const f of facts) lines.push(`- ${f.kind} ${f.key}: ${f.value} (source ${f.source}, ${f.recorded_at.slice(0, 10)})`);
    }
    const work = this.current("work", subject);
    if (work.length) {
      lines.push("## Our work with them");
      for (const w of work.filter(x => x.kind !== "commitment")) lines.push(`- ${w.key}: ${w.value} (${w.recorded_at.slice(0, 10)})`);
    }
    return lines.join("\n");
  }
}

export class ScopedMemory {
  constructor(private mem: Memory, private agent: Agent) {}
  private can(op: "reads" | "writes", scope: Scope) {
    if (!this.agent.memory[op].includes(scope)) throw new ScopeError(`${this.agent.id} may not ${op === "reads" ? "read" : "write"} ${scope} memory`);
  }
  write(e: Omit<Parameters<Memory["write"]>[0], "written_by">): MemoryEntry {
    this.can("writes", e.scope);
    return this.mem.write({ ...e, written_by: this.agent.id });
  }
  current(scope: Scope, subject: string): MemoryEntry[] { this.can("reads", scope); return this.mem.current(scope, subject); }
}
