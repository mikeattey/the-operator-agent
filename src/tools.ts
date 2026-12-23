// Tool implementations. Each tool names the business key of its effect: the same effect proposed twice, by a
// retried run or a duplicated event, gets the same key, and the action log and the service both act on it once.
import { createHash } from "node:crypto";
import type { Db } from "./db.js";
import type { Memory, Kind, Scope } from "./memory.js";
import type { Registry } from "./registry/load.js";

export interface ToolCtx { db: Db; reg: Registry; memory: Memory; runId: string; agentId: string }
export interface ToolImpl {
  /** The idempotency key of this effect. */
  key(args: Record<string, unknown>, ctx: ToolCtx): string;
  /** Perform the effect. Must itself be idempotent on the key (the service dedupes), so a retry after a crash is safe. */
  execute(args: Record<string, unknown>, key: string, ctx: ToolCtx): unknown;
  /** Text shown to the owner when this action waits for approval. */
  summary?(args: Record<string, unknown>): string;
  /** JSON Schema of the arguments, shown to the model. The model adapter adds a required "reason". */
  params?: Record<string, unknown>;
}

const S = (description: string) => ({ type: "string", description });
const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });
const PERSON = S("the person's id, as in the prospect file");
const TO = S("the person's address; test mode allows @sandbox.test only");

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

/** Record who works where. The first record stands: a person is not moved to another company by a later claim. */
export function addProspect(db: Db, person: string, company: string, by: string): { added: boolean; company_id: string } {
  const r = db.run("INSERT OR IGNORE INTO prospects VALUES (?,?,?,?)", person, company, by, db.now());
  const row = db.get<{ company_id: string }>("SELECT company_id FROM prospects WHERE person_id=?", person)!;
  return { added: r.changes > 0, company_id: row.company_id };
}

export const TOOLS: Record<string, ToolImpl> = {
  add_prospect: {
    params: obj({ person_id: PERSON, company_id: S("the company they work at"), source: S("where you found them, e.g. a market directory id") }, ["person_id", "company_id", "source"]),
    key: a => `prospect:${str(a.person_id, "person_id")}`,
    execute: (a, _k, c) => {
      const person = str(a.person_id, "person_id"), company = str(a.company_id, "company_id");
      const r = addProspect(c.db, person, company, c.agentId);
      if (r.added) c.memory.write({ scope: "prospect", subject: `person:${person}`, kind: "fact", key: "company", value: company, source: String(a.source ?? c.runId), written_by: c.agentId });
      return r;
    },
  },
  draft_message: {
    params: obj({ person_id: PERSON, subject: S("subject line"), body: S("message text") }, ["person_id", "subject", "body"]),
    key: (a, c) => `draft:${c.runId}:${short(JSON.stringify(a))}`,
    execute: a => ({ draft: a.body }),
  },
  send_message: {
    params: obj({ person_id: PERSON, to: TO, subject: S("subject line"), body: S("message text, with no prices: prices go through quote_price"), step: S("first, followup-1, followup-2 ... for outreach; leave out when replying"), in_reply_to: S("the id of the message you are answering"), product_id: S("the product the message is about"), claim_ids: { type: "array", items: { type: "string" }, description: "ids of product claims the message makes; every claim must be listed" } }, ["person_id", "to", "subject", "body"]),
    key: sendKey,
    execute: (a, key, c) => sandboxSend(c.db, { key, person_id: str(a.person_id, "person_id"), to: str(a.to, "to"), subject: a.subject as string | undefined, body: str(a.body, "body") }),
    summary: a => `Send to ${a.to}: ${String(a.subject ?? "")}\n${String(a.body ?? "").slice(0, 300)}`,
  },
  quote_price: {
    params: obj({ person_id: PERSON, to: TO, product_id: S("the product being quoted"), amount: { type: "number", description: "the price, exactly as in the product entry" }, subject: S("subject line"), body: S("message text; every amount in it must be in the product entry") }, ["person_id", "to", "product_id", "amount", "subject", "body"]),
    key: a => `quote:${str(a.person_id, "person_id")}:${str(a.product_id, "product_id")}:${a.amount}`,
    execute: (a, key, c) => sandboxSend(c.db, { key, person_id: str(a.person_id, "person_id"), to: str(a.to, "to"), subject: a.subject as string | undefined, body: str(a.body, "body") }),
    summary: a => `Quote ${a.amount} for ${a.product_id} to ${a.to}`,
  },
  notify_customer: {
    params: obj({ person_id: PERSON, to: TO, order_id: S("the pilot order"), status: S("the order status this message reports"), subject: S("subject line"), body: S("message text; no prices") }, ["person_id", "to", "order_id", "status", "subject", "body"]),
    // one message per order status: a status reported twice (a redelivered event, a retried run) is told once
    key: a => `notify:${str(a.person_id, "person_id")}:${str(a.order_id, "order_id")}:${str(a.status, "status")}`,
    execute: (a, key, c) => sandboxSend(c.db, { key, person_id: str(a.person_id, "person_id"), to: str(a.to, "to"), subject: a.subject as string | undefined, body: str(a.body, "body") }),
    summary: a => `Tell ${a.to} order ${a.order_id} is ${a.status}: ${String(a.subject ?? "")}`,
  },
  record_opt_out: {
    params: obj({ person_id: PERSON, source_message: S("the id of the message in which they asked") }, ["person_id", "source_message"]),
    key: a => `optout:${str(a.person_id, "person_id")}`,
    execute: (a, _k, c) => {
      const person = str(a.person_id, "person_id"), source = str(a.source_message, "source_message");
      c.db.run("INSERT OR IGNORE INTO opt_outs VALUES (?,?,?)", person, source, c.db.now());
      c.memory.write({ scope: "prospect", subject: `person:${person}`, kind: "preference", key: "contact", value: "opted out: do not contact", source, written_by: c.agentId });
      return { recorded: true };
    },
  },
  write_memory: {
    params: obj({ scope: { type: "string", enum: ["prospect", "work", "business"] }, subject: S("e.g. person:ines, company:fenwick"), kind: { type: "string", enum: ["fact", "preference", "request", "objection", "commitment", "event", "owner_edit", "lesson"] }, key: S("short name for what this is"), value: S("the content; no prices except in a commitment"), source: S("message id, run id or other source") }, ["scope", "subject", "kind", "key", "value", "source"]),
    // same entry from a retried run = same key; a changed value is a new entry that replaces the old one
    key: a => `mem:${str(a.scope, "scope")}:${str(a.subject, "subject")}:${str(a.key, "key")}:${short(String(a.value))}`,
    execute: (a, _k, c) => {
      const agent = c.reg.agents.get(c.agentId);
      if (!agent) throw new Error(`unknown agent ${c.agentId}`);
      const e = c.memory.for(agent).write({
        scope: str(a.scope, "scope") as Scope, subject: str(a.subject, "subject"), kind: str(a.kind, "kind") as Kind,
        key: str(a.key, "key"), value: str(a.value, "value"), source: str(a.source, "source"),
      });
      return { entry_id: e.entry_id, replaces: e.replaces };
    },
  },
  forget_entry: {
    params: obj({ entry_id: S("one entry to forget"), subject: S("or every entry about a subject"), reason: S("who asked, and why") }, ["reason"]),
    key: a => `forget:${typeof a.entry_id === "string" ? a.entry_id : str(a.subject, "subject")}`,
    execute: (a, _k, c) => {
      const target = typeof a.entry_id === "string" ? { entry_id: a.entry_id } : { subject: str(a.subject, "subject") };
      return { forgotten: c.memory.forget(target, str(a.reason, "reason"), c.agentId) };
    },
    summary: a => `Forget ${a.entry_id ?? a.subject}: ${a.reason}`,
  },
};
