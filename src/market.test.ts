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
import { fact, marketView, pageText, setFact, TRANSLATE, worldSlots } from "./market.js";
import { ScriptedModel } from "./model.js";
import { decide } from "./policy.js";
import { defaultProviders } from "./providers.js";
import { Memory } from "./memory.js";
import { loadRegistry } from "./registry/load.js";
import { addProspect, orderId, TOOLS as OUR_TOOLS, type ToolCtx } from "./tools.js";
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
    // the world's answers, in its wrapper, as a practice run returned them
    const ok = (response: unknown) => ({ ok: true, data: { status: "ok", replayed: false, response, tool: name }, error: null, grade: null });
    if (name.startsWith("teamchat_") && args.channel !== "#practice-approvals")
      return text({ ok: true, data: { status: "error", replayed: false, response: { error: "channel_unknown" }, tool: name }, error: null, grade: null });
    this.calls.push({ name, args });
    const answers: Record<string, unknown> = {
      crm_list_leads: ok({ leads: [{ lead_id: "p1", company: "P1 Labs", size: 40, stage: "new" }, { lead_id: "p2", company: "P2 Ops", size: 8, stage: "new" }] }),
      world_channel_list: { ok: true, data: { channels: [
        { id: "p1_cto_email", owner: "person:p1_cto", kind: "comms/email", handle: "owen@p1labs.example", mode: "direct" },
        { id: "p2_ops_email", owner: "person:p2_ops", kind: "comms/email", handle: "sana@p2ops.example", mode: "direct" },
        { id: "p_owner_slack", owner: "person:p_owner", kind: "comms/slack", handle: "#practice-approvals", mode: "group" },
        { id: "practice_email", owner: "component:brand_growth", kind: "comms/email", handle: "sandbox@example", mode: "direct" }] }, error: null },
      calendar_list_slots: ok({ owner: "p_owner", slots: ["p-d1-1000", "p-d3-1000"] }),
      calendar_list_bookings: ok({ bookings: [{ slot: "p-d3-1000", lead_id: "p9" }], count: 1 }),
      policy_list: ok({ pages: [{ id: "pricing", title: "Pricing" }] }),
      policy_read: ok({ text: "Pilots are free for companies with fewer than 10 people. Product A pilot: $4,000." }),
      teamchat_request_approval: ok({ approval_id: "wap-1", status: "pending" }),
      view: { ok: true, data: { run: { clock: "09:00" }, personas: [{ id: "p_owner", display_name: "Samira Patel", role: "owner" }, { id: "p1_cto", display_name: "Owen Brooks", role: "prospect-cto" }] }, error: null },
      ask_person: { ok: true, data: { persona_id: "p_owner", reply: "The client must keep all data in the EU." }, error: null },
    };
    return text(answers[name] ?? ok({ ok: true }));
  }
  async close() {}
}
const err = (t: string): ToolResult => ({ isError: true, content: [{ type: "text", text: t }] });
const text = (v: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(v) }] });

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
  assert.deepEqual(worldSlots(db), ["p-d1-1000"], "slot ids, and a booked slot is not open");
  const facts = defaultProviders(db, new Memory(db), reg).market_facts!({ agent: reg().agents.get("conversation")!, event: { event_id: "e", kind: "reply_received", payload: {} }, form: "fields" });
  assert.match(facts, /P1 Labs/);
  assert.match(facts, /open call slots: p-d1-1000/);
  assert.match(facts, /fewer than 10 people/);
  assert.match(facts, /their own email channel/);
  assert.ok(toolsFor(reg().agents.get("conversation")!, reg()).some(t => t.function.name === "book_call"), "book_call is offered once the world has open slots");
  assert.equal(decide(reg(), db, "conversation", "book_call", { person_id: "p1_cto", to: "p1_cto", slot: "p-d1-1000" }).tier, "act_notify");
  assert.equal(decide(reg(), db, "conversation", "book_call", { person_id: "p1_cto", to: "p1_cto", slot: "p-d3-1000" }).tier, "never", "booked already");
  const ctx = buildContext(reg().agents.get("conversation")!, { event_id: "e", kind: "reply_received", payload: { person_id: "p1_cto", text: "hi" } }, defaultProviders(db, new Memory(db), reg));
  assert.ok(!ctx.missing.includes("market_facts"));
});

test("actions: each becomes the world's own tool call, with its required arguments and a key per call", async () => {
  const { sync, action, calls, db } = setup();
  await sync.tick(); // facts first: the mail channel
  action("send:p1_cto:re:p1-mail", "send_message", { person_id: "p1_cto", to: "p1_cto", subject: "Re: Pilot ready", body: "Glad to hear it.", in_reply_to: "p1-mail" });
  action("optout:p2_ops", "record_opt_out", { person_id: "p2_ops", source_message: "p2-optout" });
  action("stage:p1_cto:replied:r", "update_pipeline_stage", { person_id: "p1_cto", stage: "replied", reason: "asked to book a call" });
  action("call:p1_cto:p-d1-1000", "book_call", { person_id: "p1_cto", to: "p1_cto", slot: "p-d1-1000", subject: "Call", body: "See you on day 1 at 10:00." });
  action("handoff:p3_sec:r", "hand_to_owner", { person_id: "p3_sec", company_id: "p3", reason: "asks for air-gapped on-prem" });
  action("prospect:p1_cto", "add_prospect", { person_id: "p1_cto", company_id: "p1", source: "market" });
  await sync.tick();
  assert.deepEqual(calls("world_channel_send")[0], { channel_id: "p1_cto_email", format: "text", to: "owen@p1labs.example",
    payload: { subject: "Re: Pilot ready", body: "Glad to hear it.", text: "Glad to hear it.", in_reply_to: "p1-mail" }, idempotency_key: "send:p1_cto:re:p1-mail" });
  assert.deepEqual(calls("crm_record_opt_out"), [{ person_id: "p2_ops", reason: "asked to opt out (message p2-optout)", idempotency_key: "optout:p2_ops" }]);
  assert.deepEqual(calls("crm_upsert_lead").map(a => [a.lead_id, a.stage]), [["p2", "opted_out"], ["p1", "contacted"], ["p1", "call_booked"], ["p3", "handed_to_owner"]],
    "an opt-out also closes the lead when that person is its only contact");
  assert.deepEqual(calls("calendar_book_call"), [{ lead_id: "p1", slot: "p-d1-1000", attendees: "p1_cto", idempotency_key: "call:p1_cto:p-d1-1000" }]);
  assert.equal(calls("world_channel_send")[1].idempotency_key, "call:p1_cto:p-d1-1000:3", "the invitation is the booking's third call");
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
  assert.equal(decide(reg(), db, "conversation", "quote_price", { person_id: "p1_cto", to: "p1_cto", product_id: "product-a", amount: 4500, subject: "Pilot", body: "The pilot is $4,500." }).tier, "act_notify",
    "a market run: the owner's price, no rule holds it, so it goes out and the owner is told");
  assert.equal(decide(reg(), db, "conversation", "quote_price", { person_id: "p1_cto", to: "p1_cto", product_id: "product-a", amount: 4000, subject: "Pilot", body: "The pilot is $4,000." }).rule, "R4", "the old price is refused");
  const quote = { person_id: "p1_cto", to: "p1_cto", product_id: "product-a", amount: 4500, subject: "Pilot", body: "The pilot is $4,500." };
  action("quote:p1_cto:product-a:4500", "quote_price", quote, "awaiting_owner");
  db.run("INSERT INTO approvals VALUES (?,?,?,?,?,?,?,?)", "ap-q", "quote:p1_cto:product-a:4500", "r", "pending", "Quote 4500 for product-a to p1_cto", null, db.now(), null);
  await sync.tick();
  assert.deepEqual(calls("teamchat_request_approval"), [{ channel: "#practice-approvals", subject: "p1:quote_price", amount: 450000, reason: "Quote 4500 for product-a to p1_cto", idempotency_key: "ap-q" }]);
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
  assert.match(facts, /people you can ask \(ask_person\): p_owner \(Samira Patel, owner\), p1_cto \(Owen Brooks, prospect-cto\)/);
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

test("market authority: in a market run what waits only for its tier is done and the owner told; what a rule holds stays held", async () => {
  const { db, reg, sync, door } = setup();
  await sync.tick();
  const send = { person_id: "p1_cto", to: "p1_cto", subject: "Re: call", body: "Happy to book a call." };
  assert.equal(decide(reg(), db, "conversation", "send_message", send).tier, "act_notify");
  db.run("INSERT INTO opt_outs VALUES (?,?,?)", "p2_ops", "p2-optout", db.now());
  assert.equal(decide(reg(), db, "conversation", "send_message", { ...send, person_id: "p2_ops", to: "p2_ops" }).tier, "never", "R1 still holds");
  assert.equal(decide(reg(), db, "conversation", "send_message", { ...send, body: "The pilot is $3,000." }).tier, "never", "a price outside quote_price still refused");
  assert.notEqual(decide(reg(), db, "outreach", "offer_discount", { person_id: "p1_cto", product_id: "product-a", percent: 10 }).tier, "act_notify", "discounts are never on our authority");
  // a product the owner has not priced: only at a price the policy pages state ("Product A pilot: $4,000")
  const order = { person_id: "p1_cto", product_id: "product-z", start_week: "week-2", request_text: "pilot" };
  assert.equal(decide(reg(), db, "conversation", "submit_order", { ...order, amount: 4000 }).tier, "act_notify");
  assert.equal(decide(reg(), db, "conversation", "submit_order", { ...order, amount: 3000 }).rule, "R4");
  door.call("stop", { stop_id: "s1", reason: "done", virtual_now: "2026-12-23T09:00:00Z" });
  assert.equal(decide(reg(), db, "conversation", "send_message", { ...send, to: "p1_cto@sandbox.test" }).tier, "await_owner", "outside a market run the registry tier holds");
});

test("policy pages: read as text; a page that fails is kept with its error and read again at the next refresh", async () => {
  const { db, sync, world } = setup();
  const real = world.callTool.bind(world);
  let fail = true;
  world.callTool = async (name, args) => name === "policy_read" && fail ? err("page_unavailable") : real(name, args);
  await sync.tick();
  assert.deepEqual(fact(db, "policy_pages"), {});
  assert.match(JSON.stringify(fact(db, "policy_page_errors")), /page_unavailable/);
  fail = false;
  await sync.refreshFacts("run-m", world, await world.listTools());
  assert.deepEqual(fact(db, "policy_pages"), { pricing: "Pilots are free for companies with fewer than 10 people. Product A pilot: $4,000." });
  assert.equal(pageText({ page: { title: "Owner Brief", markdown: "Price: $4,000" } }), "Owner Brief\nPrice: $4,000");
});

test("an opt-out closes the lead only when that person is its only contact", () => {
  const { db } = setup();
  const ctx = { db, key: "optout:p1_cto", has: () => true };
  const stages = () => TRANSLATE.record_opt_out!({ person_id: "p1_cto", source_message: "m1" }, ctx)!.filter(c => c.tool === "crm_upsert_lead").map(c => c.args.stage);
  setFact(db, "run-m", "view", { personas: [{ id: "p1_cto", role: "prospect-cto" }] });
  assert.deepEqual(stages(), ["opted_out"]);
  setFact(db, "run-m", "view", { personas: [{ id: "p1_cto", role: "prospect-cto" }, { id: "p1_cfo", role: "prospect-cfo" }] });
  assert.deepEqual(stages(), [], "a colleague can still write in: the company stays open");
});

test("exactly once: one stage change is one CRM write, whoever makes it; a stage the lead is at is not written again; one call per person", async () => {
  const { db, reg, sync, action, calls } = setup();
  const ctx = (runId: string) => ({ db, runId }) as unknown as ToolCtx;
  const stage = { person_id: "p1_cto", stage: "qualified", reason: "ready" };
  assert.equal(OUR_TOOLS.update_pipeline_stage.key(stage, ctx("run-a")), OUR_TOOLS.update_pipeline_stage.key(stage, ctx("run-b")),
    "two agent runs moving p1 to qualified in one market run are one effect");
  assert.equal(OUR_TOOLS.send_message.key({ person_id: "p1_cto", in_reply_to: "p1-mail" }, ctx("run-a")), "send:p1_cto:re:p1-mail");
  assert.equal(OUR_TOOLS.send_message.key({ person_id: "p1_cto" }, ctx("run-a")), "send:p1_cto:turn:run-a", "a reply with no message id or step still has a key");
  await sync.tick();
  // book_call writes call_booked; an agent's own update to call_booked afterwards is not a second write
  action("call:p1_cto:p-d1-1000", "book_call", { person_id: "p1_cto", to: "p1_cto", slot: "p-d1-1000", subject: "Call", body: "Booked." });
  await sync.tick();
  action("stage:p1_cto:call_booked:run-m", "update_pipeline_stage", { person_id: "p1_cto", stage: "call_booked", reason: "booked" });
  await sync.tick();
  assert.deepEqual(calls("crm_upsert_lead").map(a => a.stage), ["call_booked"], "written once");
  assert.equal(db.get<{ state: string }>("SELECT state FROM world_sync WHERE action_key='stage:p1_cto:call_booked:run-m'")!.state, "local");
  // a stage the world already lists is not written either (crm_list_leads: p2 is "new")
  action("stage:p2_ops:new:run-m", "update_pipeline_stage", { person_id: "p2_ops", stage: "new", reason: "listed" });
  await sync.tick();
  assert.equal(calls("crm_upsert_lead").length, 1);
  // one call per person: the same person in another slot is refused
  db.run("INSERT INTO calls VALUES (?,?,?,?,?,?)", "p-d1-1000", "p1_cto", "p1", "conversation", "call:p1_cto:p-d1-1000", db.now());
  db.run("DELETE FROM world_facts WHERE name='bookings'");
  const again = decide(reg(), db, "conversation", "book_call", { person_id: "p1_cto", to: "p1_cto", slot: "p-d3-1000" });
  assert.equal(again.tier, "never");
  assert.match(again.reason, /already has a call booked at p-d1-1000/);
});
