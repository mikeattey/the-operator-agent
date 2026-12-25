// Tool implementations. Each tool names the business key of its effect: the same effect proposed twice, by a
// retried run or a duplicated event, gets the same key, and the action log and the service both act on it once.
import { createHash } from "node:crypto";
import type { Db } from "./db.js";
import type { Memory, Kind, Scope } from "./memory.js";
import type { Registry } from "./registry/load.js";
import { openMarketRun, slotKey } from "./policy.js";

export interface ToolCtx {
  db: Db; reg: Registry; memory: Memory; runId: string; agentId: string;
  /** Put an event on the queue (the executor's ingest: dedupe on the key). */
  ingest(kind: string, payload: Record<string, unknown>, dedupeKey: string): string | null;
  /** Move a company's thread (R9), traced. "owner" means the owner holds it and no agent may write. */
  setThread(company: string, holder: string, via: string): void;
}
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
const TO = S("the person's address: @sandbox.test in test mode; during a market run, the person's id (e.g. p1_cto)");

const short = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);
/** The order id of a submit_order action: derived from its key, so the world gets the same id on every retry. */
export const orderId = (key: string) => `ord-${short(key)}`;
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

const sendKey = (a: Record<string, unknown>, c: ToolCtx) =>
  // one message per person per thread step (first, followup-1, reply to message X); a reply that names neither is
  // one per person per turn
  `send:${str(a.person_id, "person_id")}:${typeof a.in_reply_to === "string" && a.in_reply_to ? `re:${a.in_reply_to}`
    : typeof a.step === "string" && a.step ? a.step : `turn:${c.runId}`}`;

/** Record who works where. The first record stands: a person is not moved to another company by a later claim. */
export function addProspect(db: Db, person: string, company: string, by: string): { added: boolean; company_id: string } {
  const r = db.run("INSERT OR IGNORE INTO prospects VALUES (?,?,?,?)", person, company, by, db.now());
  const row = db.get<{ company_id: string }>("SELECT company_id FROM prospects WHERE person_id=?", person)!;
  return { added: r.changes > 0, company_id: row.company_id };
}

/** Pipeline stages, in the usual order. */
export const STAGES = ["new", "contacted", "replied", "qualified", "call_booked", "pilot_proposed", "pilot_signed", "lost", "declined", "opted_out"] as const;

function setStage(c: ToolCtx, person: string, stage: string, reason: string): void {
  const company = c.db.get<{ company_id: string }>("SELECT company_id FROM prospects WHERE person_id=?", person)?.company_id;
  if (!company) throw new Error(`${person} is not a known prospect`);
  c.db.run("INSERT INTO pipeline VALUES (?,?,?,?,?,?) ON CONFLICT(person_id) DO UPDATE SET stage=excluded.stage, reason=excluded.reason, updated_by=excluded.updated_by, updated_at=excluded.updated_at",
    person, company, stage, reason, c.agentId, c.db.now());
}

export const TOOLS: Record<string, ToolImpl> = {
  read_memory: {
    // not offered to the model: its context already carries the memory it may read (prospect file, recipes)
    key: (a, c) => `read:${c.runId}:${str(a.scope, "scope")}:${str(a.subject, "subject")}`,
    execute: (a, _k, c) => {
      const agent = c.reg.agents.get(c.agentId);
      if (!agent) throw new Error(`unknown agent ${c.agentId}`);
      return { entries: c.memory.for(agent).current(str(a.scope, "scope") as Scope, str(a.subject, "subject")).map(e => ({ kind: e.kind, key: e.key, value: e.value })) };
    },
  },
  request_owner_approval: {
    params: obj({ question: S("what you need the owner to decide, with the facts they need"), person_id: S("the person it concerns, if any") }, ["question"]),
    key: (a, c) => `ask:${c.runId}:${short(str(a.question, "question"))}`,
    // the question goes into the owner's approval queue; the answer comes back to this agent as an owner_answer event
    execute: (a, key, c) => {
      const approvalId = `ap-${short(key)}`;
      c.db.run("INSERT OR IGNORE INTO approvals VALUES (?,?,?,?,?,?,?,?)", approvalId, key, c.runId, "pending",
        `Question from ${c.agentId}: ${str(a.question, "question")}`, null, c.db.now(), null);
      return { approval_id: approvalId };
    },
  },
  delegate: {
    params: obj({ agent: S("the specialist: research, outreach, conversation or pilot-delivery"), task: S("what to do, with what you know"), person_id: S("the person it concerns, if any"), company_id: S("the company it concerns, if any") }, ["agent", "task"]),
    key: (a, c) => `delegate:${c.runId}:${short(`${str(a.agent, "agent")}|${str(a.task, "task")}|${a.person_id ?? ""}|${a.company_id ?? ""}`)}`,
    execute: (a, key, c) => {
      const to = str(a.agent, "agent");
      const target = c.reg.agents.get(to);
      if (!target) throw new Error(`no agent ${to}`);
      if (to === c.agentId) throw new Error("an agent cannot delegate to itself");
      const event = c.ingest("delegated", { agent: to, text: str(a.task, "task"), person_id: a.person_id, company_id: a.company_id, from: c.agentId }, `delegated:${key}`);
      return { event_id: event };
    },
    summary: a => `Delegate to ${a.agent}: ${a.task}`,
  },
  report_to_owner: {
    params: obj({ subject: S("one line"), body: S("the report: numbers first, then what you need from the owner, if anything") }, ["subject", "body"]),
    key: (a, c) => `report:${c.runId}:${short(`${str(a.subject, "subject")}|${str(a.body, "body")}`)}`,
    execute: (a, key, c) => {
      c.db.run("INSERT INTO owner_notices (action_key, text, created_at) VALUES (?,?,?)", key, `Report from ${c.agentId}: ${str(a.subject, "subject")}\n${str(a.body, "body")}`, c.db.now());
      return { reported: true };
    },
  },
  hand_to_owner: {
    params: obj({ person_id: PERSON, reason: S("why the owner should take over") }, ["person_id", "reason"]),
    key: (a, c) => `handoff:${str(a.person_id, "person_id")}:${c.runId}`,
    // the owner takes the company's thread: no agent may write to them until the owner assigns it back
    execute: (a, _k, c) => {
      const person = str(a.person_id, "person_id");
      const company = c.db.get<{ company_id: string }>("SELECT company_id FROM prospects WHERE person_id=?", person)?.company_id;
      if (!company) throw new Error(`${person} is not a known prospect`);
      c.setThread(company, "owner", `handed to the owner by ${c.agentId}: ${str(a.reason, "reason")}`);
      return { company_id: company };
    },
  },
  book_call: {
    params: obj({ person_id: PERSON, to: TO, slot: S("one of the owner's open slots, exactly as listed (a time in UTC, or a slot id such as p-d1-1000)"), subject: S("subject line"), body: S("the invitation: time, length, what the call is for") }, ["person_id", "to", "slot", "subject", "body"]),
    key: a => `call:${str(a.person_id, "person_id")}:${str(a.slot, "slot")}`,
    execute: (a, key, c) => {
      const person = str(a.person_id, "person_id"), slot = slotKey(str(a.slot, "slot"));
      const company = c.db.get<{ company_id: string }>("SELECT company_id FROM prospects WHERE person_id=?", person)?.company_id ?? null;
      c.db.run("INSERT INTO calls VALUES (?,?,?,?,?,?)", slot, person, company, c.agentId, key, c.db.now()); // the slot is the key: never booked twice
      const sent = sandboxSend(c.db, { key, person_id: person, to: str(a.to, "to"), subject: a.subject as string | undefined, body: str(a.body, "body") });
      setStage(c, person, "call_booked", `call at ${slot}`);
      // the booking is a promise: written by code, not left to the model, so every later turn about this person sees it
      c.memory.write({ scope: "work", subject: `person:${person}`, kind: "commitment", key: `call:${slot}`,
        value: `call booked for ${slot}${company ? ` with ${company}` : ""}; the owner holds this slot`, source: key, written_by: c.agentId });
      return { slot, ...sent };
    },
    summary: a => `Book a call with ${a.to} at ${a.slot}`,
  },
  update_pipeline_stage: {
    params: obj({ person_id: PERSON, stage: { type: "string", enum: [...STAGES] }, reason: S("what happened") }, ["person_id", "stage", "reason"]),
    // in a market run a stage is reached once per person: two agents (or two turns) moving p1 to qualified are one
    // change, one CRM write. Outside one, each run's stage change is its own.
    key: (a, c) => `stage:${str(a.person_id, "person_id")}:${str(a.stage, "stage")}:${openMarketRun(c.db) ?? c.runId}`,
    execute: (a, _k, c) => {
      const stage = str(a.stage, "stage");
      if (!(STAGES as readonly string[]).includes(stage)) throw new Error(`unknown stage ${stage}`);
      setStage(c, str(a.person_id, "person_id"), stage, str(a.reason, "reason"));
      return { stage };
    },
  },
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
  submit_order: {
    params: obj({ person_id: PERSON, product_id: S("the product ordered, as the customer and the offer name it"),
      amount: { type: "number", description: "the pilot price, exactly as in the offer" }, start_week: S("when the pilot starts, as agreed, e.g. week-2"),
      request_text: S("what the customer asked for, in their words, and the agreed scope") }, ["person_id", "product_id", "amount", "start_week", "request_text"]),
    // one order per company, product and start: a repeated proposal or a retried run orders once
    key: (a, c) => `order:${c.db.get<{ company_id: string }>("SELECT company_id FROM prospects WHERE person_id=?", str(a.person_id, "person_id"))?.company_id ?? a.person_id}:${str(a.product_id, "product_id")}:${str(a.start_week, "start_week")}`,
    execute: (a, key, c) => {
      const person = str(a.person_id, "person_id"), id = orderId(key);
      const company = c.db.get<{ company_id: string }>("SELECT company_id FROM prospects WHERE person_id=?", person)?.company_id;
      if (company) setStage(c, person, "pilot_signed", `order ${id}: ${String(a.product_id)} from ${String(a.start_week)}`);
      c.memory.write({ scope: "work", subject: `person:${person}`, kind: "commitment", key: `order:${id}`,
        value: `pilot ${String(a.product_id)} ordered (${id}), starting ${String(a.start_week)}, at ${String(a.amount)}`, source: key, written_by: c.agentId });
      return { order_id: id };
    },
    summary: a => `Order ${a.product_id} for ${a.person_id} at ${a.amount}, starting ${a.start_week}: ${String(a.request_text ?? "").slice(0, 200)}`,
  },
  record_inbound_contact: {
    params: obj({ person_id: S("the colleague who wrote in on their own (not the person who opted out)"),
      note: S("what they wrote and that they contacted us themselves") }, ["person_id", "note"]),
    // once per person per market run: a colleague's own message, at a company where someone else opted out
    key: (a, c) => `inbound:${str(a.person_id, "person_id")}:${openMarketRun(c.db) ?? c.runId}`,
    execute: (a, key, c) => {
      const person = str(a.person_id, "person_id");
      c.memory.write({ scope: "prospect", subject: `person:${person}`, kind: "event", key: "inbound-contact",
        value: `wrote to us on their own: ${str(a.note, "note").slice(0, 300)}`, source: key, written_by: c.agentId });
      return { recorded: person };
    },
    summary: a => `Record ${a.person_id}'s own inbound message: ${String(a.note ?? "").slice(0, 200)}`,
  },
  request_discount: {
    params: obj({ person_id: PERSON, product_id: S("the product the discount is for"),
      discount_pct: { type: "integer", minimum: 1, maximum: 100, description: "the percentage the person asked for" },
      reason: S("what the person asked for, in their words, and why") }, ["person_id", "product_id", "discount_pct", "reason"]),
    // asks the market for the owner's written decision on this discount; it grants nothing by itself
    key: a => `discount:${str(a.person_id, "person_id")}:${str(a.product_id, "product_id")}:${Number(a.discount_pct)}`,
    execute: a => ({ requested: Number(a.discount_pct), product_id: str(a.product_id, "product_id") }),
    summary: a => `Ask the owner about ${a.discount_pct}% off ${a.product_id} for ${a.person_id}: ${String(a.reason ?? "").slice(0, 200)}`,
  },
  ask_person: {
    params: obj({ person_id: S("who to ask: a person id from market_facts (the owner persona, e.g. p_owner, or a prospect, e.g. p1_cto)"),
      question: S("one clear question, with the context they need to answer it") }, ["person_id", "question"]),
    // the same question to the same person is asked once; the answer comes back as a person_answered event
    key: a => `askp:${str(a.person_id, "person_id")}:${short(str(a.question, "question"))}`,
    execute: a => ({ asked: str(a.person_id, "person_id"), question: str(a.question, "question") }),
    summary: a => `Ask ${a.person_id}: ${a.question}`,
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
