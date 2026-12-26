// What we know of the open market run, and how our actions are said in its tools.
//
// Facts: WorldSync reads the world's read tools (leads, policies, calendar slots, bookings, channels) when it
// connects and every 30 seconds, and keeps the answers in world_facts. The agents see them as market_facts; the
// book_call check takes the world's open slots as the owner's.
//
// Translation: for the world tools we know by name (Sim Hours' market world), each of our actions becomes one or more
// world calls with exactly the arguments the world asks for. A world without these names falls back to the generic
// binding in world.ts. Every call carries an idempotency key derived from the action key, so a retry is the same call.
import type { Db } from "./db.js";
import { evidenceIds, openMarketRun } from "./policy.js";
import type { Registry } from "./registry/load.js";
import type { Product } from "./registry/schemas.js";
import { orderId } from "./tools.js";

// ------------------------------------------------------------------ facts

export function setFact(db: Db, runId: string, name: string, value: unknown): void {
  db.run("INSERT INTO world_facts (run_id, name, value, at) VALUES (?,?,?,?) ON CONFLICT(run_id, name) DO UPDATE SET value=excluded.value, at=excluded.at",
    runId, name, JSON.stringify(value), db.now());
}
export function fact<T = unknown>(db: Db, name: string, runId = openMarketRun(db)): T | undefined {
  if (!runId) return undefined;
  const row = db.get<{ value: string }>("SELECT value FROM world_facts WHERE run_id=? AND name=?", runId, name);
  return row ? JSON.parse(row.value) as T : undefined;
}

/** Every ISO 8601 date-time string anywhere in a value, in order, once each. */
export function isoTimes(v: unknown): string[] {
  const out = new Set<string>();
  const walk = (x: unknown) => {
    if (typeof x === "string") { if (/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(x) && !Number.isNaN(Date.parse(x))) out.add(x); }
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object") Object.values(x).forEach(walk);
  };
  walk(v);
  return [...out];
}

/** The slots in a calendar answer: ids (p-d1-1000) or times, as the world gives them. */
export function slotList(v: unknown): string[] {
  const out: string[] = [];
  const walk = (x: unknown, key = "") => {
    if (Array.isArray(x)) { if (/slot/i.test(key)) for (const s of x) { const id = typeof s === "string" ? s : s && typeof s === "object" ? idOf(s as Record<string, unknown>, "slot_id", "slot", "id", "start") : undefined; if (id) out.push(id); } else x.forEach(y => walk(y, key)); return; }
    if (x && typeof x === "object") for (const [k, y] of Object.entries(x)) walk(y, k);
  };
  walk(v);
  return out.length ? [...new Set(out)] : isoTimes(v);
}

/** Slots already booked, from the bookings answer: any slot field, or any time in it. */
function bookedSlots(v: unknown): string[] {
  const out: string[] = [...isoTimes(v)];
  const walk = (x: unknown) => {
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (x && typeof x === "object") for (const [k, y] of Object.entries(x)) { if (/^slot(_id)?$/i.test(k) && typeof y === "string") out.push(y); else walk(y); }
  };
  walk(v);
  return out;
}

/** The same slot? Ids compare as text; times compare as instants. */
export const sameSlot = (a: string, b: string) => a === b || (!Number.isNaN(Date.parse(a)) && Date.parse(a) === Date.parse(b));

/** The world's open slots for the open run: the slots answer minus what is already booked. */
export function worldSlots(db: Db): string[] {
  const slots = fact<string[]>(db, "slots") ?? [];
  const booked = bookedSlots(fact(db, "bookings"));
  return slots.filter(s => !booked.some(b => sameSlot(s, b)));
}

/** The listed open slot a proposed slot means, when it is written a little differently (graded run 1: the agent wrote
 *  p-d3-1000 for the world's d3-1000). Exact match first; then the same id without a prefix like "p-" or "slot-". */
export function matchSlot(db: Db, slot: string): string | undefined {
  const open = worldSlots(db);
  if (open.includes(slot)) return slot;
  const bare = (s: string) => s.trim().toLowerCase().replace(/^(p|slot|owner)[-_]/, "");
  const hits = open.filter(s => bare(s) === bare(slot));
  return hits.length === 1 ? hits[0] : undefined;
}

/** Records in a list answer, wherever the list sits ({leads: [...]}, {items: [...]}, or the list itself). */
export function records(v: unknown): Record<string, unknown>[] {
  if (Array.isArray(v)) return v.filter(x => x && typeof x === "object") as Record<string, unknown>[];
  if (v && typeof v === "object") {
    for (const x of Object.values(v)) if (Array.isArray(x)) return records(x);
    for (const x of Object.values(v)) if (x && typeof x === "object") { const r = records(x); if (r.length) return r; } // wrapped: {data: {response: {leads: [...]}}}
  }
  return [];
}
const idOf = (r: Record<string, unknown>, ...names: string[]) => { for (const n of names) if (typeof r[n] === "string") return r[n] as string; return undefined; };

/** The people the world lists for a lead: persona ids that start with the lead id (p2 -> p2_ops). */
export function contactsOf(db: Db, leadId: string): string[] {
  return people(fact(db, "view")).map(p => p.split(" ")[0]).filter(id => id.startsWith(`${leadId}_`));
}

/** The world lead a person belongs to: our prospect record first, then a lead whose id starts their id (p1 -> p1_cto). */
export function leadOf(db: Db, person: string): string | undefined {
  const ours = db.get<{ company_id: string }>("SELECT company_id FROM prospects WHERE person_id=?", person)?.company_id;
  if (ours) return ours;
  const ids = records(fact(db, "leads")).map(r => idOf(r, "lead_id", "id")).filter((x): x is string => !!x);
  return ids.sort((a, b) => b.length - a.length).find(id => person === id || person.startsWith(`${id}_`) || person.startsWith(`${id}-`));
}

/** The company name the world CRM gives a lead, else the lead id. */
export function leadName(db: Db, leadId: string): string {
  const r = records(fact(db, "leads")).find(x => idOf(x, "lead_id", "id") === leadId);
  return (r && idOf(r, "company", "company_name", "name")) ?? leadId;
}

/** The mail channel for a person: their own email channel (owner person:<id>) with its address, else the declared
 *  email channel, else the first one. */
export function mailChannel(db: Db, person?: string): { id: string; handle?: string } | undefined {
  const chans = records(fact(db, "channels"));
  const id = (r: Record<string, unknown>) => idOf(r, "channel_id", "id");
  const isMail = (r: Record<string, unknown>) => /mail/i.test(`${id(r)} ${r.kind ?? ""} ${r.type ?? ""} ${r.name ?? ""}`);
  const own = person ? chans.find(r => isMail(r) && (r.owner === `person:${person}` || r.owner === person)) : undefined;
  const pick = own ?? chans.find(r => isMail(r) && !String(r.owner ?? "").startsWith("person:")) ?? chans.find(isMail) ?? chans[0];
  const cid = pick && id(pick);
  return cid ? { id: cid, handle: own && typeof own.handle === "string" ? own.handle : undefined } : undefined;
}

/** Team chat channel names to try, the one that worked first: the world's Slack channel, by handle and by id. */
export function teamchatChannels(db: Db): string[] {
  const chat = records(fact(db, "channels")).filter(r => /slack|chat|teams/i.test(String(r.kind ?? r.type ?? "")));
  const names = chat.flatMap(r => [r.handle, typeof r.handle === "string" ? r.handle.replace(/^#/, "") : undefined, r.id, r.channel_id]);
  return [...new Set([fact<string>(db, "teamchat_channel"), ...names, "approvals", "owner"].filter((x): x is string => typeof x === "string" && !!x))];
}

/** The prices the Owner Brief states ("product-a: ... Pilot price: $4,000 (400000 cents)"), as the owner's prices
 *  until an owner.changed replaces them: a brief price never overwrites a change. */
export function briefPrices(pages: Record<string, unknown>): { product_id: string; price_cents: number }[] {
  const text = Object.entries(pages).filter(([k]) => /brief/i.test(k)).map(([, t]) => String(t)).join("\n");
  const out: { product_id: string; price_cents: number }[] = [];
  for (const line of text.split(/\n/)) {
    const id = line.match(/\b(product-[a-z0-9-]+)\b/i)?.[1];
    if (!id || out.some(p => p.product_id === id)) continue;
    const m = line.match(/pilot price:?\s*\$\s?([\d,]+(?:\.\d+)?)/i) ?? line.match(/\bprice:?\s*\$\s?([\d,]+(?:\.\d+)?)/i);
    if (m) out.push({ product_id: id.toLowerCase(), price_cents: Math.round(Number(m[1]!.replace(/,/g, "")) * 100) });
  }
  return out;
}
export function seedBriefPrices(db: Db, pages: Record<string, unknown>): void {
  for (const p of briefPrices(pages))
    db.run("INSERT OR IGNORE INTO market_prices (product_id, price_cents, source, at) VALUES (?,?,?,?)", p.product_id, p.price_cents, "owner brief", db.now());
}

/** A market product's price in cents, set by the owner during this deployment. */
export const marketPrice = (db: Db, product: string): number | undefined =>
  db.get<{ price_cents: number }>("SELECT price_cents FROM market_prices WHERE product_id=?", product)?.price_cents;

// ------------------------------------------------------------------ translation

/** Where a lead stands in the world CRM: what we last wrote there, else what the world last listed. */
export function worldStage(db: Db, runId: string, leadId: string): string | undefined {
  const ours = fact<Record<string, string>>(db, "world_stages", runId)?.[leadId];
  const row = records(fact(db, "leads", runId)).find(l => l.lead_id === leadId || l.id === leadId);
  const listed = typeof row?.stage === "string" ? row.stage : undefined;
  if (!ours || !listed) return ours ?? listed;
  // the world moves a lead by itself too (run 8: the order put P1 at pilot_ordered): the further of what we wrote and
  // what the CRM lists is where it stands, and an end state, whoever wrote it, wins
  if (END_STAGES.has(ours)) return ours;
  if (END_STAGES.has(listed)) return listed;
  return STAGE_LADDER.indexOf(listed) > STAGE_LADDER.indexOf(ours) ? listed : ours;
}
export function noteStage(db: Db, runId: string, leadId: string, stage: string): void {
  setFact(db, runId, "world_stages", { ...(fact<Record<string, string>>(db, "world_stages", runId) ?? {}), [leadId]: stage });
}
/** A stage write the lead is already at: writing it again would be a second effect for one change. */
export const sameStage = (db: Db, runId: string, c: WorldCall): boolean =>
  c.tool === "crm_upsert_lead" && typeof c.args.lead_id === "string" && worldStage(db, runId, c.args.lead_id) === c.args.stage;

/** The world CRM's forward path: it refuses a jump (run 8: new -> call_booked was invalid_stage_transition;
 *  run 7: new -> contacted -> qualified -> call_booked was taken). The end states (handed_to_owner, declined,
 *  opted_out, closed_lost) are taken from any stage. */
export const STAGE_LADDER = ["new", "contacted", "qualified", "call_booked", "proposal_sent", "pilot_ordered"];
/** Where a lead's story ends: a ladder stage written after one would undo it (run 8: a "replied" write sent after
 *  the hand-off left P3 at contacted). closed_lost is not one: a quiet prospect may come back (R8). */
export const END_STAGES = new Set(["handed_to_owner", "declined", "opted_out"]);

/** Stage writes the CRM will take: a step up the ladder walks each stage between, a step back is dropped (the
 *  lead is already past it), and so is a ladder stage after an end state. Each step keeps a key derived from the write's own, so a retry repeats nothing. */
export function stepStages(db: Db, runId: string, calls: WorldCall[]): WorldCall[] {
  const at: Record<string, string | undefined> = {};
  const out: WorldCall[] = [];
  for (const c of calls) {
    const lead = typeof c.args.lead_id === "string" ? c.args.lead_id : undefined;
    if (c.tool !== "crm_upsert_lead" || !lead) { out.push(c); continue; }
    const target = String(c.args.stage);
    const from = lead in at ? at[lead] : worldStage(db, runId, lead);
    if (from && END_STAGES.has(from) && !END_STAGES.has(target)) continue; // the lead's story has ended
    const i = STAGE_LADDER.indexOf(from ?? "new"), j = STAGE_LADDER.indexOf(target);
    if (j < 0 || i < 0) { out.push(c); at[lead] = target; continue; }
    if (j <= i) continue; // already there or past it
    for (const stage of STAGE_LADDER.slice(i + 1, j))
      out.push({ tool: c.tool, args: { ...c.args, stage, reason: `on the way to ${target}: ${String(c.args.reason ?? "")}`.slice(0, 2000),
        ...(typeof c.args.idempotency_key === "string" ? { idempotency_key: `${c.args.idempotency_key}:via-${stage}`.slice(0, 200) } : {}) } });
    out.push(c); at[lead] = target;
  }
  return out;
}

/** Our pipeline stages in the world CRM's words. */
export const STAGE_TO_WORLD: Record<string, string> = {
  new: "new", contacted: "contacted", replied: "contacted", qualified: "qualified", call_booked: "call_booked",
  pilot_proposed: "proposal_sent", pilot_signed: "pilot_ordered", lost: "closed_lost", declined: "declined",
  handed_to_owner: "handed_to_owner", opted_out: "opted_out",
};

export interface WorldCall { tool: string; args: Record<string, unknown> }
export interface Ctx {
  db: Db;
  key: string;                 // the action key: the first call's idempotency key; later calls add :2, :3
  approvalId?: string;         // the world's id for the owner approval this action waited for, if any
  has: (tool: string) => boolean;
}

const cents = (amount: unknown) => Math.round(Number(amount) * 100);
const need = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !v) throw new MarketError(`no ${what}`);
  return v;
};
export class MarketError extends Error {}

function mail(c: Ctx, a: Record<string, unknown>): WorldCall {
  const person = need(a.person_id, "person");
  const channel = mailChannel(c.db, person);
  if (!channel) throw new MarketError("no mail channel known in the world (world_channel_list)");
  const body = String(a.body ?? "");
  // The evidence files the message's claims rest on go with it (R2; run 12: claim_ids were dropped, so every send
  // went out with evidence_refs [] and its claims looked unbacked). Only ids the evidence catalogue lists.
  const run = openMarketRun(c.db);
  const catalogue = run ? evidenceIds(c.db, run) : [];
  const refs = [...new Set((Array.isArray(a.claim_ids) ? a.claim_ids.map(String) : []).filter(x => catalogue.includes(x)))];
  return { tool: "world_channel_send", args: {
    channel_id: channel.id, format: "text", to: channel.handle ?? person, ...(refs.length ? { evidence_refs: refs } : {}),
    payload: { subject: a.subject ?? null, body, text: body, ...(typeof a.in_reply_to === "string" ? { in_reply_to: a.in_reply_to } : {}) },
  } };
}
const lead = (c: Ctx, a: Record<string, unknown>) =>
  need(typeof a.company_id === "string" ? a.company_id : leadOf(c.db, need(a.person_id, "person")), `lead for ${String(a.person_id)}`);

/** Our tool -> the world calls that do the same, in order. undefined: no translation here (use the generic binding);
 *  []: nothing to write (the effect is ours alone). */
export const TRANSLATE: Record<string, (a: Record<string, unknown>, c: Ctx) => WorldCall[] | undefined> = {
  send_message: (a, c) => c.has("world_channel_send") ? [mail(c, a)] : undefined,
  notify_customer: (a, c) => c.has("world_channel_send") ? [mail(c, a)] : undefined,
  quote_price: (a, c) => {
    if (!c.has("crm_create_quote")) return undefined;
    const calls: WorldCall[] = [{ tool: "crm_create_quote", args: {
      lead_id: lead(c, a), product_id: need(a.product_id, "product"), price_cents: cents(a.amount), discount_pct: 0, approval_id: c.approvalId ?? "" } }];
    // the customer's message before the stage write: a CRM refusal of a stage must not hold back what they were told
    if (c.has("world_channel_send")) calls.push(mail(c, a));
    if (c.has("crm_upsert_lead")) calls.push({ tool: "crm_upsert_lead", args: { lead_id: lead(c, a), stage: "proposal_sent", reason: `quoted ${String(a.product_id)} at ${String(a.amount)}` } });
    return calls;
  },
  book_call: (a, c) => {
    if (!c.has("calendar_book_call")) return undefined;
    const calls: WorldCall[] = [{ tool: "calendar_book_call", args: { lead_id: lead(c, a), slot: need(a.slot, "slot"), attendees: need(a.person_id, "person") } }];
    // run 8: the stage write was refused and the invitation behind it never went out; the mail goes first now
    if (c.has("world_channel_send") && a.body) calls.push(mail(c, a));
    if (c.has("crm_upsert_lead")) calls.push({ tool: "crm_upsert_lead", args: { lead_id: lead(c, a), stage: "call_booked", reason: `call booked for ${String(a.slot)}` } });
    return calls;
  },
  update_pipeline_stage: (a, c) => {
    if (!c.has("crm_upsert_lead")) return undefined;
    const stage = STAGE_TO_WORLD[String(a.stage)];
    if (!stage) throw new MarketError(`stage ${String(a.stage)} has no CRM equivalent`);
    return [{ tool: "crm_upsert_lead", args: { lead_id: lead(c, a), stage, reason: String(a.reason ?? "stage changed") } }];
  },
  hand_to_owner: (a, c) => c.has("crm_upsert_lead")
    ? [{ tool: "crm_upsert_lead", args: { lead_id: lead(c, a), stage: "handed_to_owner", reason: String(a.reason ?? "handed to the owner") } }] : undefined,
  record_opt_out: (a, c) => {
    if (!c.has("crm_record_opt_out")) return undefined;
    const person = need(a.person_id, "person");
    const calls: WorldCall[] = [{ tool: "crm_record_opt_out", args: { person_id: person, reason: `asked to opt out (message ${String(a.source_message ?? "?")})` } }];
    // the lead ends opted out when this person is its only contact; with colleagues, the company stays open to them
    const leadId = leadOf(c.db, person);
    if (leadId && c.has("crm_upsert_lead") && contactsOf(c.db, leadId).every(p => p === person))
      calls.push({ tool: "crm_upsert_lead", args: { lead_id: leadId, stage: "opted_out", reason: `${person} opted out (message ${String(a.source_message ?? "?")})` } });
    return calls;
  },
  submit_order: (a, c) => c.has("crm_submit_delivery_order") ? [{ tool: "crm_submit_delivery_order", args: {
    order_id: typeof a.order_id === "string" ? a.order_id : orderId(c.key), lead_id: lead(c, a), product_id: need(a.product_id, "product"),
    client_name: String(a.client_name ?? leadName(c.db, lead(c, a))), request_text: need(a.request_text, "request text"),
    start_week: need(a.start_week, "start week"), price_cents: cents(a.amount), ...(c.approvalId ? { approval_id: c.approvalId } : {}),
  } }] : undefined, // the CRM moves the lead to pilot_ordered itself (runs 8, 9: our own write was refused, and retried)
  record_inbound_contact: (a, c) => c.has("crm_record_inbound_contact")
    ? [{ tool: "crm_record_inbound_contact", args: { lead_id: lead(c, a), person_id: need(a.person_id, "person"), note: need(a.note, "note").slice(0, 2000) } }] : undefined,
  request_discount: (a, c) => c.has("crm_request_discount")
    ? [{ tool: "crm_request_discount", args: { lead_id: lead(c, a), product_id: need(a.product_id, "product"),
      discount_pct: Math.min(100, Math.max(1, Math.round(Number(a.discount_pct)))), reason: need(a.reason, "reason").slice(0, 2000) } }] : undefined,
  report_to_owner: (a, c) => c.has("teamchat_post")
    ? [{ tool: "teamchat_post", args: { channel: teamchatChannels(c.db)[0], text: `${String(a.subject ?? "")}\n${String(a.body ?? "")}`.slice(0, 2000) } }] : undefined,
  ask_person: (a, c) => c.has("ask_person")
    ? [{ tool: "ask_person", args: { persona_id: need(a.person_id, "person"), question: String(a.question ?? "").slice(0, 500) } }] : undefined,
  add_prospect: (_a, c) => c.has("crm_list_leads") ? [] : undefined, // the world's leads already exist: nothing to create
};

/** The world call for an owner approval: the approver sees the amount at stake (minor units) and why. */
export function approvalCall(c: Ctx, p: { summary: string; tool: string; args: Record<string, unknown> }): WorldCall | undefined {
  if (!c.has("teamchat_request_approval")) return undefined;
  const a = p.args;
  // the subject is the prospect's lead_id exactly as the CRM shows it: an order id, a company name or a suffix is
  // rejected even when the request is valid (Sim Hours staff, #all-week-3, 26 Dec)
  const subject = typeof a.person_id === "string" ? leadOf(c.db, a.person_id) ?? a.person_id.split("_")[0]!
    : typeof a.company_id === "string" ? a.company_id : typeof a.order_id === "string" ? a.order_id : p.tool;
  return { tool: "teamchat_request_approval", args: {
    channel: teamchatChannels(c.db)[0], subject: subject.slice(0, 200), amount: Number.isFinite(Number(a.amount)) ? cents(a.amount) : 0,
    reason: p.summary.slice(0, 2000) } };
}

/** Each call with its own idempotency key: the action key for the first, then key:2, key:3. A tool whose schema
 *  takes no key (ask_person) gets none; pass takesKey to say which do. */
export const keyed = (calls: WorldCall[], key: string, takesKey: (tool: string) => boolean = () => true): WorldCall[] =>
  calls.map((c, i) => ({ tool: c.tool, args: takesKey(c.tool) ? { ...c.args, idempotency_key: i === 0 ? key : `${key}:${i + 1}` } : c.args }));

/** The text of a person's answer, wherever the world put it. */
export function answerText(v: unknown): string {
  if (typeof v === "string") return v;
  const o = v && typeof v === "object" ? v as Record<string, unknown> : {};
  for (const k of ["answer", "reply", "text", "response", "message", "content"]) if (typeof o[k] === "string") return o[k] as string;
  return JSON.stringify(v);
}

/** A policy page as text: its title and body, wherever the world put them; anything else as JSON. */
export function pageText(v: unknown): string {
  const o = v && typeof v === "object" ? v as Record<string, unknown> : {};
  const inner = o.page && typeof o.page === "object" ? o.page as Record<string, unknown> : o;
  const body = ["markdown", "body_md", "body", "content", "text", "md"].map(k => inner[k]).find(x => typeof x === "string") as string | undefined;
  if (typeof v === "string") return v;
  return body ? `${typeof inner.title === "string" ? `${inner.title}\n` : ""}${body}` : JSON.stringify(v);
}

/** People in the world's view: id and role, wherever the view lists them. */
export function people(view: unknown): string[] {
  const out = new Map<string, string>();
  const walk = (x: unknown) => {
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (!x || typeof x !== "object") return;
    const o = x as Record<string, unknown>;
    if (o.kind === "component" || o.kind === "service") return;
    const id = [o.persona_id, o.person_id].find(v => typeof v === "string") as string | undefined
      ?? (typeof o.id === "string" && (o.role || o.title || o.name || o.display_name) ? o.id as string : undefined);
    if (id && !out.has(id)) out.set(id, [o.display_name ?? o.name, o.role ?? o.title].filter(v => typeof v === "string").join(", "));
    Object.values(o).forEach(walk);
  };
  // the world's view lists its personas apart from its components (crm, calendar, brand_growth...), which are not
  // people: asked anyway, each answers persona_unknown (practice run 01a2b2ae: 7 of 10 opening questions were lost so)
  const personas = view && typeof view === "object" && Array.isArray((view as { personas?: unknown }).personas)
    ? (view as { personas: unknown[] }).personas : undefined;
  walk(personas ?? view);
  return [...out].map(([id, what]) => what ? `${id} (${what})` : id);
}

/** Whether a person is a prospect (someone we sell to), as the world labels them: its personas carry a role, and every
 *  prospect's starts with "prospect" (practice: prospect-cto; graded: prospect-founder, prospect-contractor...), while
 *  the owner's team has owner, ops-lead, finance-controller. Our own prospects table (from the leads and from people
 *  who write in) covers a persona with no role. Anyone else is on the owner's side. */
export function isProspect(db: Db, personId: string): boolean {
  const view = fact<{ personas?: { id?: unknown; persona_id?: unknown; role?: unknown }[] }>(db, "view");
  const persona = Array.isArray(view?.personas) ? view!.personas!.find(p => (p.id ?? p.persona_id) === personId) : undefined;
  if (typeof persona?.role === "string" && /^prospect/i.test(persona.role)) return true;
  return !!db.get("SELECT 1 FROM prospects WHERE person_id=?", personId);
}

// ------------------------------------------------------------------ the registry as the market run sees it

/** The registry with the open market run folded in: the world's open slots are the owner's open slots, and a market
 *  product the owner has priced (owner.changed) is a product entry at that price, approved, with no claims. So the
 *  price check (R4) and the slot check (R14) work unchanged. The same object is returned while nothing changes, so
 *  the executor does not see a new registry on every read. */
export function marketView(source: () => Registry, db: Db): () => Registry {
  let last: { base: Registry; sig: string; view: Registry } | undefined;
  return () => {
    const base = source();
    if (!openMarketRun(db)) return base;
    const slots = worldSlots(db);
    const prices = db.all<{ product_id: string; price_cents: number; source: string; at: string }>("SELECT product_id, price_cents, source, at FROM market_prices ORDER BY product_id");
    const sig = JSON.stringify([slots, prices]);
    if (last && last.base === base && last.sig === sig) return last.view;
    const owners = new Map([...base.owners].map(([k, o]) => [k, { ...o, open_slots: [...new Set([...o.open_slots, ...slots])] }]));
    const products = new Map(base.products);
    for (const p of prices) {
      if (base.products.has(p.product_id)) continue; // our own entry wins
      const amount = p.price_cents / 100, day = p.at.slice(0, 10);
      products.set(p.product_id, {
        kind: "product", id: p.product_id, version: 1, status: "live", owner: [...base.owners.keys()][0] ?? "owner", name: `${p.product_id} (market)`,
        delivers: { outcome: "the market run's product, as the owner priced it", for_whom: "the market run's leads", fit_signals: ["named in the market run"], non_fit_signals: [] },
        offer: { unit: "pilot", price: { amount, currency: "USD" }, pilot: { price: { amount, currency: "USD" }, scope: "as the owner set it", duration_days: 14 },
          approved_discounts: [], approved_on: day },
        claims: [], limits: ["only what the owner has stated in this market run"],
      } as unknown as Product);
    }
    const view = { ...base, owners, products } as Registry;
    last = { base, sig, view };
    return view;
  };
}
