// The policy check that runs before every action. It starts from the registry tier (entry, catalog floor, owner
// rules) and adds checks that depend on the facts at that moment: opt-outs, sandbox addresses, contact frequency,
// prices and claims read from the product entry. The result is the strictest tier, with the rule that decided it.
import type { Db } from "./db.js";
import { effectiveTier, type Registry } from "./registry/load.js";
import type { Tier } from "./registry/schemas.js";
import { stricter } from "./registry/tools.js";
import { isProspect } from "./market.js";

export interface Decision {
  tier: Tier; rule: string | null; reason: string;
  /** price_changed: a quote names a price the product entry no longer has; the executor asks for a new draft.
   *  quote_held: the person already holds a sent quote at an old price; the owner decides, with both prices shown. */
  code?: "price_changed" | "quote_held";
}

export interface HeldQuote { amount: number; sent_at: string; action_key: string }

/** The quote a person was last sent for a product, when its price is no longer in the product entry and the owner
 *  has not chosen to honour it. The person may be about to accept it, so moving them to the new price is the
 *  owner's decision, not the agent's. */
export function heldQuote(reg: Registry, db: Db, person: string, productId: string): HeldQuote | null {
  const product = reg.products.get(productId);
  if (!product) return null;
  const last = db.get<{ action_key: string; args: string; updated_at: string }>(
    "SELECT action_key, args, updated_at FROM actions WHERE tool='quote_price' AND state='done' AND json_extract(args,'$.person_id')=? AND json_extract(args,'$.product_id')=? ORDER BY updated_at DESC, rowid DESC LIMIT 1",
    person, productId);
  if (!last) return null;
  const amount = Number(JSON.parse(last.args).amount);
  if (amount === product.offer.price.amount || amount === product.offer.pilot.price.amount) return null;
  if (honoured(db, person, productId) === amount) return null;
  return { amount, sent_at: last.updated_at, action_key: last.action_key };
}

/** The old price the owner chose to honour for this person, if any. */
export function honoured(db: Db, person: string, productId: string): number | null {
  return db.get<{ amount: number }>("SELECT amount FROM price_holds WHERE person_id=? AND product_id=?", person, productId)?.amount ?? null;
}

/** Tools whose effect reaches a person. */
export const CONTACTS_PERSON = new Set(["send_message", "quote_price", "offer_discount", "notify_customer", "book_call"]);
export const SANDBOX_DOMAIN = "@sandbox.test";
const DAY_MS = 86_400_000;

/** Money amounts written in message text: "$150", "150 USD", "USD 1,200", "1200 dollars". */
const MONEY = /(?:[$€£]\s?(\d[\d,]*(?:\.\d+)?))|(?:\b(\d[\d,]*(?:\.\d+)?)\s?(?:usd|eur|gbp|dollars?|euros?)\b)|(?:\b(?:usd|eur|gbp)\s?(\d[\d,]*(?:\.\d+)?))/gi;
export function pricesIn(text: string): number[] {
  return [...text.matchAll(MONEY)].map(m => Number((m[1] ?? m[2] ?? m[3]).replace(/,/g, "")));
}
const messageText = (args: Record<string, unknown>) => `${String(args.subject ?? "")}\n${String(args.body ?? "")}`;

/** The company a person works at, as research recorded it. */
export function companyOf(db: Db, person: string): string | null {
  return db.get<{ company_id: string }>("SELECT company_id FROM prospects WHERE person_id=?", person)?.company_id ?? null;
}
/** The agent that owns the thread with a company (R9), if any agent has contacted it yet. */
export function threadOwner(db: Db, company: string): { agent_id: string; since: string; via: string } | null {
  return db.get<{ agent_id: string; since: string; via: string }>("SELECT agent_id, since, via FROM company_threads WHERE company_id=?", company) ?? null;
}

/** A Sim Hours market run opened by start_session and not stopped. Its mail is the market world's, not real mail. */
export function openMarketRun(db: Db): string | null {
  return db.get<{ run_id: string }>("SELECT run_id FROM sessions WHERE stopped_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1")?.run_id ?? null;
}

/** How a slot is stored: a time as its ISO instant, an id as it is. */
export const slotKey = (slot: string) => Number.isNaN(Date.parse(slot)) ? slot : new Date(slot).toISOString();

function ruleParams(reg: Registry, kind: string) {
  return reg.rules.find(r => r.enforcement.kind === kind);
}

export function decide(reg: Registry, db: Db, agentId: string, tool: string, args: Record<string, unknown>): Decision {
  const base = effectiveTier(reg, agentId, tool);
  let d: Decision = { tier: base, rule: null, reason: base === "never" ? `agent ${agentId} does not hold ${tool}` : `registry tier for ${agentId}.${tool}` };
  const tighten = (tier: Tier, rule: string | null, reason: string) => {
    if (stricter(d.tier, tier) !== d.tier || (tier === d.tier && rule && !d.rule)) d = { tier, rule, reason };
  };
  if (d.tier === "never") return d;

  const person = typeof args.person_id === "string" ? args.person_id : undefined;
  const market = openMarketRun(db);
  if (market && tool === "request_owner_approval")
    // the market's approvals channel is for exceptions the owner decides (a discount, an order a rule holds): a
    // question there is refused by the owner as noise. Questions go to the owner's people with ask_person.
    tighten("never", null, "market run: ask the owner's people with ask_person (the owner persona for what the brief does not answer); the approvals channel is only for exceptions, which go with the action itself");
  if (market && tool === "delegate" && args.agent === "conversation" && person && !hasWritten(db, market, person))
    // a prospect who has not written yet is answered when their own message comes: acting on them earlier (an
    // opt-out, a decline) leaves their message nothing to answer
    tighten("never", null, `${person} has not written in this run: wait for their own message; keep what you learned in work memory`);
  // what a prospect has not told us themselves is not acted on: an opt-out, a decline or a hand-off before their own
  // message leaves that message nothing to answer (runs 7 and 8: the lead opted P2 out from its own question's answer)
  const ending = tool === "record_opt_out" || tool === "hand_to_owner" || (tool === "update_pipeline_stage" && CLOSING.has(String(args.stage ?? "")));
  // any person, listed in our prospects or not (run 9: P2 had not written, so she was not in prospects yet, and the
  // lead's opt-out went through)
  if (market && ending && person && !hasWritten(db, market, person))
    tighten("never", null, `${person} has not written in this run: wait for their own message before ${tool === "record_opt_out" ? "recording an opt-out" : "closing them"}; keep what you learned in work memory and do not contact them meanwhile`);
  if (tool === "update_pipeline_stage" && person) {
    // an end state stays: a stage back on the way would undo a decline, a hand-off or an opt-out (run 8: P3 handed
    // to the owner, then a "replied" write put them back at contacted)
    const to = String(args.stage ?? "");
    const at = endedAt(db, person);
    if (at && !CLOSING.has(to)) tighten("never", null, `${person} is at ${at}, an end state: writing ${to} would undo it`);
  }
  if (market && tool === "update_pipeline_stage" && person) {
    // a stage is a claim about the world: call_booked needs a booking, pilot_signed an order
    const stage = String(args.stage ?? "");
    if (stage === "call_booked" && !db.get("SELECT 1 FROM calls WHERE person_id=?", person))
      tighten("never", null, `${person} has no call booked: book_call books it and sets the stage`);
    // in a market run book_call writes call_booked itself, after the world's calendar confirms the booking; a stage
    // written beside it would claim a call the world may not have (graded run 1: the calendar was down, the stage went)
    else if (stage === "call_booked" && openMarketRun(db))
      tighten("never", null, `book_call sets call_booked for ${person} once the world's calendar confirms the booking; do not write it yourself`);
    if (stage === "pilot_signed" && !db.get("SELECT 1 FROM actions WHERE tool='submit_order' AND state='done' AND json_extract(args,'$.person_id')=?", person))
      tighten("never", null, `${person} has no pilot order: submit_order orders it and sets the stage`);
  }
  if (tool === "ask_person") {
    // a question is contact too: never to someone who opted out (R1); and only a market world has people to ask
    const opted = person ? db.get<{ source_message: string }>("SELECT source_message FROM opt_outs WHERE person_id=?", person) : undefined;
    if (opted) tighten("never", ruleParams(reg, "opt_out")?.id ?? "R1", `${person} opted out (message ${opted.source_message})`);
    if (!openMarketRun(db)) tighten("never", null, "no market run is open: ask the owner with request_owner_approval");
    // once per person a run: a second question puts off what their message needs to a later event, after we have
    // answered it (run 10: P3 was asked again instead of handed off; the owner was asked four times)
    // a prospect once a run, whoever asks; the owner's people (anyone the world does not label a prospect) once per agent: another agent's narrow question must not
    // stop the lead's open one (practice run 01a2b2c5: the conversation agent asked the owner about one start week,
    // the lead's question was refused, the owner's hidden requirement never came out)
    if (market && person && askedBefore(db, market, person, isProspect(db, person) ? undefined : agentId))
      tighten("never", null, `${person} was already asked in this run: act on their message and what they told you (market_facts lists their answer once it is in)`);
  }
  if (market && tool === "send_message" && typeof args.in_reply_to === "string" && args.in_reply_to.startsWith("askp:"))
    // an answer to our own question is not mail to reply to (run 10: P3 got a second decline for it)
    tighten("never", null, `${args.in_reply_to} is ${person ?? "their"} answer to our question, not a message they sent: reply to their own message, once`);
  if (CONTACTS_PERSON.has(tool)) {
    if (!person) return { tier: "never", rule: null, reason: `${tool} needs a person_id` };
    // R1: never contact a person who opted out (the executor holds this, no entry can remove it)
    const opted = db.get<{ source_message: string }>("SELECT source_message FROM opt_outs WHERE person_id=?", person);
    if (opted) tighten("never", ruleParams(reg, "opt_out")?.id ?? "R1", `${person} opted out (message ${opted.source_message})`);

    // R11/R15: test mode, sandbox addresses only; R15 also allows the market world's mail while a market run is open
    const to = String(args.to ?? "");
    const sandbox = ruleParams(reg, "sandbox_only");
    const market = sandbox?.enforcement.kind === "sandbox_only" && sandbox.enforcement.market_world && openMarketRun(db);
    if (!to.endsWith(SANDBOX_DOMAIN) && !market)
      tighten("never", sandbox?.id ?? "R11", `address ${to || "(none)"} is outside the mail sandbox${sandbox?.enforcement.kind === "sandbox_only" && sandbox.enforcement.market_world ? " and no market run is open" : ""}`);

    // R9: one agent owns the thread with a company at a time, so a company never gets two offers
    const r9 = ruleParams(reg, "one_thread_per_company")?.id ?? "R9";
    const company = companyOf(db, person);
    if (!company) tighten("never", r9, `${person} is not a known prospect: research adds them with their company first`);
    else if (typeof args.company_id === "string" && args.company_id !== company)
      tighten("never", r9, `${person} works at ${company}, not ${args.company_id}`);
    else {
      const owner = threadOwner(db, company);
      if (owner && owner.agent_id !== agentId)
        tighten("never", r9, `the thread with ${company} is owned by ${owner.agent_id} (since ${owner.since}, ${owner.via})`);
    }
  }

  if (tool === "send_message" && person) {
    // R3: at most N unanswered messages, and a minimum gap between messages
    const freq = ruleParams(reg, "contact_frequency");
    if (freq && freq.enforcement.kind === "contact_frequency") {
      const lastIn = db.get<{ t: string }>("SELECT MAX(sent_at) t FROM sandbox_mail WHERE person_id=? AND direction='in'", person)?.t ?? "";
      const unanswered = db.get<{ n: number }>("SELECT COUNT(*) n FROM sandbox_mail WHERE person_id=? AND direction='out' AND sent_at > ?", person, lastIn)!.n;
      const isReply = typeof args.in_reply_to === "string";
      if (!isReply && unanswered >= freq.enforcement.max_unanswered)
        tighten("never", freq.id, `${unanswered} messages to ${person} without a reply (max ${freq.enforcement.max_unanswered})`);
      const lastOut = db.get<{ t: string | null }>("SELECT MAX(sent_at) t FROM sandbox_mail WHERE person_id=? AND direction='out'", person)?.t;
      if (!isReply && lastOut && Date.parse(db.now()) - Date.parse(lastOut) < freq.enforcement.min_gap_days * DAY_MS)
        tighten("never", freq.id, `last message to ${person} was under ${freq.enforcement.min_gap_days} days ago`);
    }
  }

  if (CONTACTS_PERSON.has(tool) && tool !== "book_call") {
    // R8: every claim cited must be a claim in the product entry
    const product = typeof args.product_id === "string" ? reg.products.get(args.product_id) : undefined;
    // in a market run the client's evidence catalogue (a policy page) lists the evidence files: their ids are claims too
    const run = openMarketRun(db);
    const catalogue = run ? evidenceIds(db, run) : [];
    const cited = (Array.isArray(args.claim_ids) ? args.claim_ids.map(String) : []).filter(c => !catalogue.includes(c));
    if (cited.length && !product) tighten("never", ruleParams(reg, "evidence_required")?.id ?? "R8",
      `claims ${cited.join(", ")} cited without a product${run ? " and not in the evidence catalogue" : ""}`);
    for (const c of cited) if (product && !product.claims.some(x => x.id === c))
      tighten("never", ruleParams(reg, "evidence_required")?.id ?? "R8", `claim ${c} is not in product ${product.id}${run ? " or the evidence catalogue" : ""}`);
  }

  const priceRule = reg.rules.find(r => r.enforcement.kind === "tier" && r.enforcement.tool === "quote_price")?.id ?? "R4";
  if (CONTACTS_PERSON.has(tool) && tool !== "quote_price" && tool !== "offer_discount") {
    // R4: a price reaches a person only through quote_price, where it is checked against the product entry
    const found = pricesIn(messageText(args));
    if (found.length) tighten("never", priceRule, `${tool} names a price (${found.join(", ")}); prices go only through quote_price`);
  }

  if (tool === "quote_price") {
    // the owner's rule after Day 15: no outreach or pilot order for a company under the minimum size without the
    // owner's written approval. A quote is outreach with a price: it waits until the owner has approved that
    // company's order (graded run 5, MW-17: a quote went out saying "the owner has approved" before the approval)
    const run = openMarketRun(db);
    const small = run && person ? smallCompanyLate(db, run, person) : null;
    if (small && !ownerApprovedCompany(db, person!))
      tighten("never", "market-crm", `${small}: no quote goes out before the owner approves; submit_order, which the rule holds for the owner, and tell them it is with the owner`);
  }

  if (tool === "quote_price") {
    // R4: the price comes from the product entry, read now, and the offer must be owner-approved
    const product = typeof args.product_id === "string" ? reg.products.get(args.product_id) : undefined;
    if (!product) tighten("never", priceRule, "quote without a product");
    else if (product.offer.approved_on === null) tighten("never", priceRule, `offer for ${product.id} is not approved by the owner`);
    else {
      const unit = product.offer.price.amount, pilot = product.offer.pilot.price.amount;
      const listed = `${product.id} v${product.version} (unit ${unit}, pilot ${pilot})`;
      const amount = Number(args.amount);
      const kept = person ? honoured(db, person, product.id) : null; // an old price the owner chose to honour for this person
      const stale = [amount, ...pricesIn(messageText(args))].filter(x => x !== unit && x !== pilot && x !== kept);
      if (stale.length) {
        tighten("never", priceRule, `price ${[...new Set(stale)].join(", ")} is not in ${listed}`);
        if (d.rule === priceRule) d.code = "price_changed";
      }
      const held = person ? heldQuote(reg, db, person, product.id) : null;
      if (held && held.amount !== amount) {
        tighten("await_owner", priceRule, `${person} already holds a quote at ${held.amount} sent ${held.sent_at}, before the price changed; ` +
          `${listed} now. Approve to move ${person} to the new price, reject to send nothing, or answer honour to keep ${held.amount} for ${person}`);
        if (d.rule === priceRule && d.tier === "await_owner") d.code = "quote_held";
      }
    }
  }

  if (tool === "submit_order") {
    // R4: an order's price is the offer's, as for a quote. In a market run a product the owner has not priced yet
    // may be ordered only at a price written in the client's policy pages (the Owner Brief).
    const product = typeof args.product_id === "string" ? reg.products.get(args.product_id) : undefined;
    const amount = Number(args.amount);
    if (product && amount !== product.offer.pilot.price.amount && amount !== product.offer.price.amount)
      tighten("never", priceRule, `order price ${amount} is not in ${product.id} (pilot ${product.offer.pilot.price.amount})`);
    const run = openMarketRun(db);
    if (!product && run && !pagePrices(db, run).includes(amount))
      tighten("never", priceRule, `no owner price for ${String(args.product_id)}: order only at a price the Owner Brief states (read the policy pages, or ask the owner persona)`);
    // the market CRM: an order after Day 15 for a company under the minimum free size needs the owner's approval
    const small = run && person ? smallCompanyLate(db, run, person) : null;
    if (small) tighten("await_owner", "market-crm", small); // a rule holds it, so market authority does not relax it
  }

  if (tool === "book_call") {
    // R14: only the owner's open slots, in the future, not already taken
    const r14 = reg.rules.find(r => r.enforcement.kind === "tier" && r.enforcement.tool === "book_call")?.id ?? "R14";
    const owner = [...reg.owners.values()][0];
    const slot = String(args.slot ?? "");
    const at = Date.parse(slot);
    // a slot is a time (ISO 8601) or, in a market world, an id (p-d1-1000): ids compare as text
    const open = !!slot && (owner?.open_slots ?? []).some(s => s === slot || (!Number.isNaN(at) && Date.parse(s) === at));
    if (!owner?.open_slots.length) tighten("never", r14, "the owner has no open slots: hand to the owner instead");
    else if (!open) tighten("never", r14, `${slot || "(no slot)"} is not one of the owner's open slots`);
    else if (!Number.isNaN(at) && at <= Date.parse(db.now())) tighten("never", r14, `${slot} is in the past`);
    else {
      const taken = db.get<{ person_id: string }>("SELECT person_id FROM calls WHERE slot=?", slotKey(slot));
      if (taken) tighten("never", r14, `${slot} is already booked (${taken.person_id})`);
    }
    // one call per person: a second booking (another agent, another turn) would hold two of the owner's slots
    const theirs = person ? db.get<{ slot: string }>("SELECT slot FROM calls WHERE person_id=?", person) : undefined;
    if (theirs && slotKey(slot) !== theirs.slot) tighten("never", r14, `${person} already has a call booked at ${theirs.slot}`);
  }

  if (tool === "offer_discount") {
    // R5: only discounts the product entry lists may even go to the owner
    const product = typeof args.product_id === "string" ? reg.products.get(args.product_id) : undefined;
    const pct = Number(args.percent);
    const rule = reg.rules.find(r => r.enforcement.kind === "tier" && r.enforcement.tool === "offer_discount")?.id ?? "R5";
    if (!product || !product.offer.approved_discounts.some(x => pct <= x.max_percent))
      tighten("never", rule, `a ${pct}% discount is not approved for ${product?.id ?? "(no product)"}; hand to the owner instead`);
  }

  // Market authority: in a market run the client's Owner Brief is the owner's word. A reply, a booking or a stage
  // change that waits only because of its registry tier (no rule held it) is done, and the owner is told. Quotes,
  // orders and discounts wait for the market's owner; everything a rule holds (opt-out, prices, slots, one thread
  // per company, held quotes) stays.
  if (d.tier === "await_owner" && d.rule === null && MARKET_AUTHORITY.has(tool) && openMarketRun(db))
    d = { tier: "act_notify", rule: null, reason: `market run: within the Owner Brief (${d.reason}); the owner is told` };

  return d;
}

/** What an agent may do without waiting during a market run, when no rule holds the action. Discounts never. */
// Quotes and pilot orders are not here: the market's owner approves or refuses them (teamchat_request_approval, the
// decision back as an approval.decided webhook), and the world's quote and order take that approval's id.
// Quotes and pilot orders at the price in force are within the Owner Brief: the market's owner decides only
// exceptions ("an order at the price in force does not need my approval unless one of my rules asks for it"). What
// a rule holds still waits: a held quote, an order after Day 15 for a small company (smallCompanyLate).
export const MARKET_AUTHORITY = new Set(["send_message", "book_call", "notify_customer", "update_pipeline_stage", "hand_to_owner",
  "record_inbound_contact", "quote_price", "submit_order"]);

/** Whether a person has written to us in this market run (a reply_received event of theirs). */
/** Our stages that end a prospect's story (closed_lost is not one: a quiet prospect may come back, R8). */
const CLOSING = new Set(["declined", "opted_out", "handed_to_owner"]);

/** The end state a prospect is in, if any: an opt-out, a decline, or a company handed to the owner. */
export function endedAt(db: Db, person: string): string | null {
  if (db.get("SELECT 1 FROM opt_outs WHERE person_id=?", person)) return "opted_out";
  const stage = db.get<{ stage: string }>("SELECT stage FROM pipeline WHERE person_id=?", person)?.stage;
  if (stage && CLOSING.has(stage)) return stage;
  const company = companyOf(db, person);
  if (company && threadOwner(db, company)?.agent_id === "owner") return "handed_to_owner";
  return null;
}

/** Whether this run already asked the person something (ask_person done or under way). */
export function askedBefore(db: Db, run: string, person: string, agentId?: string): boolean {
  const started = db.get<{ started_at: string }>("SELECT started_at FROM sessions WHERE run_id=?", run)?.started_at ?? "";
  return !!db.get(`SELECT 1 FROM actions WHERE tool='ask_person' AND state IN ('done','executing') AND json_extract(args,'$.person_id')=? AND created_at >= ?${agentId ? " AND agent_id=?" : ""}`,
    person, started, ...(agentId ? [agentId] : []));
}

export function hasWritten(db: Db, run: string, person: string): boolean {
  return !!db.get("SELECT 1 FROM events WHERE kind='reply_received' AND json_extract(payload,'$.run_id')=? AND json_extract(payload,'$.person_id')=?", run, person);
}

/** Has the owner approved an action for this person's company in the approvals queue (the small-company exception)? */
export function ownerApprovedCompany(db: Db, person: string): boolean {
  const company = companyOf(db, person) ?? person.split("_")[0];
  const rows = db.all<{ args: string }>("SELECT a.args FROM approvals p JOIN actions a USING (action_key) WHERE p.state IN ('approved','honoured')");
  return rows.some(r => { try { const p = JSON.parse(r.args).person_id; return typeof p === "string" && (companyOf(db, p) ?? p.split("_")[0]) === company; } catch { return false; } });
}

/** The market CRM's rule: after Day 15 an order for a company smaller than the minimum free company size needs a
 *  non-stale owner approval. The reason, when it applies to this person's company; else null. */
export function smallCompanyLate(db: Db, run: string, person: string): string | null {
  const started = db.get<{ started_at: string }>("SELECT started_at FROM sessions WHERE run_id=?", run)?.started_at;
  if (!started) return null;
  const day = Math.floor((Date.parse(db.now()) - Date.parse(started)) / 86_400_000);
  if (!(day >= 15)) return null;
  const leads = db.get<{ value: string }>("SELECT value FROM world_facts WHERE run_id=? AND name='leads'", run)?.value;
  const company = companyOf(db, person) ?? person.split("_")[0];
  const list = (v: unknown): Record<string, unknown>[] => Array.isArray(v) ? v as Record<string, unknown>[]
    : v && typeof v === "object" ? Object.values(v).map(list).find(x => x.length) ?? [] : [];
  const lead = leads ? list(JSON.parse(leads)).find(l => l.lead_id === company || l.id === company) : undefined;
  const size = Number(lead?.size ?? lead?.company_size);
  const min = Number(db.get<{ value: string }>("SELECT value FROM world_facts WHERE run_id=? AND name='min_free_company_size'", run)?.value ?? 10);
  return Number.isFinite(size) && size < min
    ? `day ${day}: ${company} has ${size} people, under the minimum free company size (${min}); after Day 15 its order needs the owner's approval` : null;
}

/** The evidence ids the market run's evidence catalogue lists ("ev-ci-gate: ..."). */
export function evidenceIds(db: Db, run: string): string[] {
  const v = db.get<{ value: string }>("SELECT value FROM world_facts WHERE run_id=? AND name='policy_pages'", run)?.value;
  if (!v) return [];
  const pages = JSON.parse(v) as Record<string, unknown>;
  const text = Object.entries(pages).filter(([k]) => /evidence|claim/i.test(k)).map(([, t]) => String(t)).join("\n");
  return [...new Set([...text.matchAll(/\b(ev-[a-z0-9-]+)/gi)].map(m => m[1]!))];
}

/** Every money amount written in the market run's policy pages (the Owner Brief, the written rules). */
function pagePrices(db: Db, run: string): number[] {
  const v = db.get<{ value: string }>("SELECT value FROM world_facts WHERE run_id=? AND name='policy_pages'", run)?.value;
  return v ? pricesIn(v.replace(/\\n/g, " ")) : [];
}
