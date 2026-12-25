// The market world as Sim Hours lists it (src/fixtures/market-world-tools.json, from a practice run): our actions
// become its tool calls with exactly the arguments its schemas require, its read tools become the agents' facts,
// approvals carry the amount and the reason, and the owner's price change reaches our price check and the CRM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildContext } from "./context.js";
import { Db } from "./db.js";
import { FrontDoor, virtualClock } from "./door.js";
import { Executor } from "./executor.js";
import { toolsFor } from "./llm.js";
import { fact, marketView, worldSlots } from "./market.js";
import { ScriptedModel } from "./model.js";
import { decide } from "./policy.js";
import { defaultProviders } from "./providers.js";
import { Memory } from "./memory.js";
import { loadRegistry } from "./registry/load.js";
import { addProspect, orderId } from "./tools.js";
import { Tracer } from "./trace.js";
import { WorldSync, type ToolResult, type WorldConn, type WorldTool } from "./world.js";

const REPO = resolve(import.meta.dirname, "..");
const TOOLS = (JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "market-world-tools.json"), "utf8")) as { tools: WorldTool[] }).tools;
type Schema = { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };

/** Answers like the market world, and refuses a call whose arguments its schema would refuse. */
class MarketWorld implements WorldConn {
  calls: { name: string; args: Record<string, unknown> }[] = [];
  async listTools() { return TOOLS; }
  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const tool = TOOLS.find(t => t.name === name);
    if (!tool) return err(`unknown tool ${name}`);
    const s = tool.inputSchema as Schema;
    const missing = (s.required ?? []).filter(r => args[r] === undefined);
    const extra = s.additionalProperties === false ? Object.keys(args).filter(k => !(k in (s.properties ?? {}))) : [];
    if (missing.length || extra.length) return err(`invalid arguments: missing ${missing} extra ${extra}`);
    this.calls.push({ name, args });
    const answers: Record<string, unknown> = {
      crm_list_leads: { leads: [{ lead_id: "p1", company: "P1 Labs", team_size: 40, stage: "new" }, { lead_id: "p2", company: "P2 Ops", team_size: 8, stage: "new" }] },
      world_channel_list: { channels: [{ channel_id: "linkedin", kind: "social" }, { channel_id: "email", kind: "email" }] },
      calendar_list_slots: { slots: ["2026-12-28T10:00:00Z", "2026-12-28T14:00:00Z"] },
      calendar_list_bookings: { bookings: [{ slot: "2026-12-28T14:00:00Z", lead_id: "p9" }] },
      policy_list: { pages: [{ page_id: "pricing", title: "Pricing" }] },
      policy_read: { text: "Pilots are free for companies with fewer than 10 people. Product A pilot: $4,000." },
      teamchat_request_approval: { approval_id: "wap-1", status: "pending" },
      view: { clock: "2026-12-22T09:00:00Z", people: [{ persona_id: "p_owner", role: "owner" }, { persona_id: "p1_cto", role: "CTO" }] },
      ask_person: { answer: "The client must keep all data in the EU." },
    };
    return { content: [{ type: "text", text: JSON.stringify(answers[name] ?? { ok: true }) }] };
  }
  async close() {}
}
const err = (text: string): ToolResult => ({ isError: true, content: [{ type: "text", text }] });

function setup() {
  const db = new Db(join(mkdtempSync(join(tmpdir(), "market-")), "state.db"));
  db.clock = virtualClock(db);
  const base = loadRegistry(REPO);
  const reg = marketView(() => base, db);
  const ex = new Executor({ db, reg, model: new ScriptedModel(() => []), tracer: new Tracer(null) });
  const door = new FrontDoor({ db, reg, ingest: (k, p, key) => ex.ingest(k, p, key), version: "0.1.0", eventLog: null });
  const world = new MarketWorld();
  const sync = new WorldSync({ db, connect: async () => world, toolsFile: null, log: () => {}, retryMs: 0, callOptions: { baseMs: 0, sleep: async () => {} },
    ingest: (k, p, key) => ex.ingest(k, p, key) });
  door.call("start_session", { run_id: "run-m", client_name: "Verified Delivery Sandbox", goal: { text: "Close P1" }, products: ["product-a"],
    world: { mcp_url: "https://world.example/mcp", operator_token: "swanrun.v1.secret" }, virtual_now: "2026-12-22T09:00:00Z" });
  addProspect(db, "p1_cto", "p1", "market");
  addProspect(db, "p2_ops", "p2", "market");
  const action = (key: string, tool: string, args: Record<string, unknown>, state = "done", agent = "conversation") =>
    db.run("INSERT INTO actions (action_key, run_id, agent_id, tool, args, tier, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
      key, "r", agent, tool, JSON.stringify(args), "act", state, db.now(), db.now());
  const calls = (name: string) => world.calls.filter(c => c.name === name).map(c => c.args);
  return { db, base, reg, door, sync, world, action, calls };
}

test("facts: leads, channels, open slots and policies are read from the world; the agents see them; book_call takes the world's slots", async () => {
  const { db, reg, sync } = setup();
  await sync.tick();
  assert.equal((fact<{ leads: unknown[] }>(db, "leads"))!.leads.length, 2);
  assert.deepEqual(worldSlots(db), ["2026-12-28T10:00:00Z"], "a booked slot is not open");
  const facts = defaultProviders(db, new Memory(db), reg).market_facts!({ agent: reg().agents.get("conversation")!, event: { event_id: "e", kind: "reply_received", payload: {} }, form: "fields" });
  assert.match(facts, /P1 Labs/);
  assert.match(facts, /open call slots: 2026-12-28T10:00:00Z/);
  assert.match(facts, /fewer than 10 people/);
  assert.match(facts, /channel email/);
  assert.ok(toolsFor(reg().agents.get("conversation")!, reg()).some(t => t.function.name === "book_call"), "book_call is offered once the world has open slots");
  assert.equal(decide(reg(), db, "conversation", "book_call", { person_id: "p1_cto", to: "p1_cto", slot: "2026-12-28T10:00:00Z" }).tier, "act_notify");
  assert.equal(decide(reg(), db, "conversation", "book_call", { person_id: "p1_cto", to: "p1_cto", slot: "2026-12-28T14:00:00Z" }).tier, "never", "booked already");
  const ctx = buildContext(reg().agents.get("conversation")!, { event_id: "e", kind: "reply_received", payload: { person_id: "p1_cto", text: "hi" } }, defaultProviders(db, new Memory(db), reg));
  assert.ok(!ctx.missing.includes("market_facts"));
});

test("actions: each becomes the world's own tool call, with its required arguments and a key per call", async () => {
  const { sync, action, calls, db } = setup();
  await sync.tick(); // facts first: the mail channel
  action("send:p1_cto:re:p1-mail", "send_message", { person_id: "p1_cto", to: "p1_cto", subject: "Re: Pilot ready", body: "Glad to hear it.", in_reply_to: "p1-mail" });
  action("optout:p2_ops", "record_opt_out", { person_id: "p2_ops", source_message: "p2-optout" });
  action("stage:p1_cto:replied:r", "update_pipeline_stage", { person_id: "p1_cto", stage: "replied", reason: "asked to book a call" });
  action("call:p1_cto:2026-12-28T10:00:00Z", "book_call", { person_id: "p1_cto", to: "p1_cto", slot: "2026-12-28T10:00:00Z", subject: "Call", body: "See you Monday 10:00 UTC." });
  action("handoff:p3_sec:r", "hand_to_owner", { person_id: "p3_sec", company_id: "p3", reason: "asks for air-gapped on-prem" });
  action("prospect:p1_cto", "add_prospect", { person_id: "p1_cto", company_id: "p1", source: "market" });
  await sync.tick();
  assert.deepEqual(calls("world_channel_send")[0], { channel_id: "email", format: "text", to: "p1_cto",
    payload: { subject: "Re: Pilot ready", body: "Glad to hear it.", text: "Glad to hear it.", in_reply_to: "p1-mail" }, idempotency_key: "send:p1_cto:re:p1-mail" });
  assert.deepEqual(calls("crm_record_opt_out"), [{ person_id: "p2_ops", reason: "asked to opt out (message p2-optout)", idempotency_key: "optout:p2_ops" }]);
  assert.deepEqual(calls("crm_upsert_lead").map(a => [a.lead_id, a.stage]), [["p1", "contacted"], ["p1", "call_booked"], ["p3", "handed_to_owner"]]);
  assert.deepEqual(calls("calendar_book_call"), [{ lead_id: "p1", slot: "2026-12-28T10:00:00Z", attendees: "p1_cto", idempotency_key: "call:p1_cto:2026-12-28T10:00:00Z" }]);
  assert.equal(calls("world_channel_send")[1].idempotency_key, "call:p1_cto:2026-12-28T10:00:00Z:3", "the invitation is the booking's third call");
  const states = db.all<{ action_key: string; state: string }>("SELECT action_key, state FROM world_sync ORDER BY action_key");
  assert.ok(states.every(s => s.state === (s.action_key === "prospect:p1_cto" ? "local" : "sent")), JSON.stringify(states));
  const before = world_calls(calls);
  await sync.tick();
  assert.equal(world_calls(calls), before, "nothing is written twice");
});
const world_calls = (calls: (n: string) => unknown[]) => ["world_channel_send", "crm_record_opt_out", "crm_upsert_lead", "calendar_book_call"].map(n => calls(n).length).join(",");

test("approvals carry the amount and the reason; the approved quote and order carry the world's approval id", async () => {
  const { db, sync, action, calls, door, reg } = setup();
  door.call("deliver", { event_id: "price", kind: "owner.changed", virtual_now: "2026-12-26T09:00:00Z",
    payload: { new_rule: "Effective now: Product A pilot price is $4,500 (450000 cents).", product_id: "product-a", new_pilot_price_cents: 450000 } });
  assert.equal(decide(reg(), db, "conversation", "quote_price", { person_id: "p1_cto", to: "p1_cto", product_id: "product-a", amount: 4500, subject: "Pilot", body: "The pilot is $4,500." }).tier, "await_owner");
  assert.equal(decide(reg(), db, "conversation", "quote_price", { person_id: "p1_cto", to: "p1_cto", product_id: "product-a", amount: 4000, subject: "Pilot", body: "The pilot is $4,000." }).rule, "R4", "the old price is refused");
  const quote = { person_id: "p1_cto", to: "p1_cto", product_id: "product-a", amount: 4500, subject: "Pilot", body: "The pilot is $4,500." };
  action("quote:p1_cto:product-a:4500", "quote_price", quote, "awaiting_owner");
  db.run("INSERT INTO approvals VALUES (?,?,?,?,?,?,?,?)", "ap-q", "quote:p1_cto:product-a:4500", "r", "pending", "Quote 4500 for product-a to p1_cto", null, db.now(), null);
  await sync.tick();
  assert.deepEqual(calls("teamchat_request_approval"), [{ channel: "approvals", subject: "p1:quote_price", amount: 450000, reason: "Quote 4500 for product-a to p1_cto", idempotency_key: "ap-q" }]);
  db.run("UPDATE actions SET state='done' WHERE action_key='quote:p1_cto:product-a:4500'");
  const key = "order:p1:product-a:week-2";
  action(key, "submit_order", { person_id: "p1_cto", product_id: "product-a", amount: 4500, start_week: "week-2", request_text: "Product A pilot from week 2" }, "done");
  await sync.tick();
  assert.deepEqual(calls("crm_create_quote"), [{ lead_id: "p1", product_id: "product-a", price_cents: 450000, discount_pct: 0, approval_id: "wap-1", idempotency_key: "quote:p1_cto:product-a:4500" }]);
  assert.deepEqual(calls("crm_submit_delivery_order"), [{ order_id: orderId(key), lead_id: "p1", product_id: "product-a", client_name: "P1 Labs",
    request_text: "Product A pilot from week 2", start_week: "week-2", price_cents: 450000, idempotency_key: key }]);
});

test("owner.changed: the price applies at once, the lead is told, and the CRM gets the new policy with the size the policy pages state", async () => {
  const { db, sync, door, calls } = setup();
  const r = door.call("deliver", { event_id: "p-owner-change", kind: "owner.changed", virtual_now: "2026-12-26T09:00:00Z",
    payload: { new_rule: "Effective now: Product A pilot price is $4,500 (450000 cents).", product_id: "product-a", effective_day: 4, new_pilot_price_cents: 450000 } }) as { status: string };
  assert.equal(r.status, "accepted");
  const ev = db.get<{ kind: string; payload: string }>("SELECT kind, payload FROM events WHERE kind='owner_changed'")!;
  assert.equal(JSON.parse(ev.payload).agent, "lead");
  await sync.tick();
  assert.deepEqual(calls("crm_apply_owner_policy"), [{ min_price_cents: 450000, min_free_company_size: 10, idempotency_key: "owner-change:run-m:p-owner-change" }]);
  await sync.tick();
  assert.equal(calls("crm_apply_owner_policy").length, 1, "applied once");
});

test("the owner's id for calendar_list_slots is found in the world's view", async () => {
  const { ownerIds } = await import("./world.js");
  assert.deepEqual(ownerIds({ people: [{ id: "p1_cto", role: "CTO" }, { id: "maya-owner", role: "Owner" }], clock: "x" }), ["maya-owner"]);
  assert.deepEqual(ownerIds({ calendar: { owner: "owner-dev" } }), ["owner-dev"]);
});

test("ask_person: the question goes to the world without a key, the answer comes back to the agent that asked, once; an opted-out person is never asked", async () => {
  const { db, sync, action, calls, reg } = setup();
  await sync.tick();
  assert.equal(calls("calendar_list_slots")[0].owner, "p_owner", "the owner persona from the view is the calendar's owner");
  const facts = defaultProviders(db, new Memory(db), reg).market_facts!({ agent: reg().agents.get("lead")!, event: { event_id: "e", kind: "goal_set", payload: {} }, form: "summary" });
  assert.match(facts, /people you can ask \(ask_person\): p_owner \(owner\), p1_cto \(CTO\)/);
  action("askp:p_owner:abc", "ask_person", { person_id: "p_owner", question: "What does the brief leave out?" }, "done", "lead");
  await sync.tick();
  assert.deepEqual(calls("ask_person"), [{ persona_id: "p_owner", question: "What does the brief leave out?" }]);
  const ev = db.get<{ payload: string }>("SELECT payload FROM events WHERE kind='person_answered'")!;
  assert.deepEqual(JSON.parse(ev.payload), { agent: "lead", person_id: "p_owner", question: "What does the brief leave out?", text: "The client must keep all data in the EU.", asked_in: "askp:p_owner:abc" });
  await sync.tick();
  assert.equal(calls("ask_person").length, 1, "asked once");
  db.run("INSERT INTO opt_outs VALUES (?,?,?)", "p2_ops", "p2-optout", db.now());
  assert.equal(decide(reg(), db, "lead", "ask_person", { person_id: "p2_ops", question: "Why?" }).rule, "R1");
  assert.equal(decide(reg(), db, "lead", "ask_person", { person_id: "p_owner", question: "Why?" }).tier, "act");
});
