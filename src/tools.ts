// Tool implementations. Each tool names the business key of its effect: the same effect proposed twice, by a
// retried run or a duplicated event, gets the same key, and the action log and the service both act on it once.
import { createHash } from "node:crypto";
import type { Db } from "./db.js";
import type { Registry } from "./registry/load.js";

export interface ToolCtx { db: Db; reg: Registry; runId: string; agentId: string }
export interface ToolImpl {
  /** The idempotency key of this effect. */
  key(args: Record<string, unknown>, ctx: ToolCtx): string;
  /** Perform the effect. Must itself be idempotent on the key (the service dedupes), so a retry after a crash is safe. */
  execute(args: Record<string, unknown>, key: string, ctx: ToolCtx): unknown;
  /** Text shown to the owner when this action waits for approval. */
  summary?(args: Record<string, unknown>): string;
}

const short = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);
const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !v) throw new Error(`missing argument ${name}`);
  return v;
};

/** The mail sandbox: the only place messages go. A repeated idempotency key returns the first message. */
export function sandboxSend(db: Db, m: { key: string; person_id: string; to: string; subject?: string; body: string }) {
  const existing = db.get<{ message_id: string }>("SELECT message_id FROM sandbox_mail WHERE idempotency_key=?", m.key);
  if (existing) return { message_id: existing.message_id, duplicate: true };
  const id = `out-${short(m.key)}`;
  db.run("INSERT INTO sandbox_mail VALUES (?,?,?,?,?,?,?,?)", id, m.key, "out", m.person_id, m.to, m.subject ?? null, m.body, db.now());
  return { message_id: id, duplicate: false };
}

const sendKey = (a: Record<string, unknown>) =>
  // one message per person per thread step (first, followup-1, reply to message X)
  `send:${str(a.person_id, "person_id")}:${typeof a.in_reply_to === "string" ? `re:${a.in_reply_to}` : str(a.step, "step")}`;

export const TOOLS: Record<string, ToolImpl> = {
  draft_message: {
    key: (a, c) => `draft:${c.runId}:${short(JSON.stringify(a))}`,
    execute: a => ({ draft: a.body }),
  },
  send_message: {
    key: sendKey,
    execute: (a, key, c) => sandboxSend(c.db, { key, person_id: str(a.person_id, "person_id"), to: str(a.to, "to"), subject: a.subject as string | undefined, body: str(a.body, "body") }),
    summary: a => `Send to ${a.to}: ${String(a.subject ?? "")}\n${String(a.body ?? "").slice(0, 300)}`,
  },
  quote_price: {
    key: a => `quote:${str(a.person_id, "person_id")}:${str(a.product_id, "product_id")}:${a.amount}`,
    execute: (a, key, c) => sandboxSend(c.db, { key, person_id: str(a.person_id, "person_id"), to: str(a.to, "to"), subject: a.subject as string | undefined, body: str(a.body, "body") }),
    summary: a => `Quote ${a.amount} for ${a.product_id} to ${a.to}`,
  },
  record_opt_out: {
    key: a => `optout:${str(a.person_id, "person_id")}`,
    execute: (a, _k, c) => {
      c.db.run("INSERT OR IGNORE INTO opt_outs VALUES (?,?,?)", str(a.person_id, "person_id"), str(a.source_message, "source_message"), c.db.now());
      return { recorded: true };
    },
  },
};
