// The practice scenario end to end, as Sim Hours plays it: start_session, the mails (normal, duplicate, opt-out,
// capability ask), the owner's price change, a tick and stop, through the door, the loop and the world sync, against
// the fake market world. The agents are scripted; what is checked is the plumbing: every deliver answers "handled"
// with what was done, each world write happens once, and the CRM ends where the goal says.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Db } from "./db.js";
import { FrontDoor, virtualClock } from "./door.js";
import { Executor } from "./executor.js";
import { MarketWorld } from "./fixtures/market-world.js";
import { marketView } from "./market.js";
import { ScriptedModel } from "./model.js";
import { loadRegistry } from "./registry/load.js";
import { Tracer } from "./trace.js";
import { WorldSync } from "./world.js";

const REPO = resolve(import.meta.dirname, "..");
const r = "scripted";

test("the practice scenario end to end: every deliver is handled, the order waits for the owner's webhook, each world write happens once, the CRM ends where the goal says", async () => {
  const db = new Db(join(mkdtempSync(join(tmpdir(), "rehearsal-")), "state.db"));
  db.clock = virtualClock(db);
  const base = loadRegistry(REPO);
  const reg = marketView(() => base, db);
  const model = new ScriptedModel((agent, ctx) => {
    if (agent.id !== "conversation") return [];
    const inbound = ctx.sections.find(s => s.source === "inbound_message")?.text ?? "";
    const answered = /event: person_answered/.test(inbound);
    if (/p1_cto/.test(inbound) && !answered)
      return [{ tool: "ask_person", args: { person_id: "p1_cto", question: "Anything you need that you have not said?" }, reason: r },
        { tool: "write_memory", args: { scope: "prospect", subject: "person:p1_cto", kind: "request", key: "wants", value: "call and pilot from week-2" }, reason: r }];
    if (/p1_cto/.test(inbound) && answered)
      return [{ tool: "book_call", args: { person_id: "p1_cto", to: "p1_cto", slot: "p-d1-1000", subject: "Call booked", body: "See you then." }, reason: r },
        { tool: "submit_order", args: { person_id: "p1_cto", product_id: "product-a", amount: 4000, start_week: "week-2", request_text: "Product A pilot from week 2" }, reason: r }];
    if (/p2_ops/.test(inbound)) return [{ tool: "record_opt_out", args: { person_id: "p2_ops", source_message: "p2-optout" }, reason: r }];
    if (/p3_sec/.test(inbound))
      return [{ tool: "send_message", args: { person_id: "p3_sec", to: "p3_sec", in_reply_to: "p3-airgap", subject: "Re: air-gapped",
          body: "We do not support air-gapped on-prem deployment. We run as cloud SaaS with a SOC 2 Type I report.", claim_ids: ["ev-soc2-type1"] }, reason: r },
        { tool: "hand_to_owner", args: { person_id: "p3_sec", reason: "asked for air-gapped on-prem deployment, which we do not offer (R3)" }, reason: r }];
    return [];
  });
  const ex = new Executor({ db, reg, model, tracer: new Tracer(null) });
  const door = new FrontDoor({ db, reg, ingest: (k, p, key) => ex.ingest(k, p, key), version: "0.1.0", eventLog: null, answerWithinMs: 5000 });
  const world = new MarketWorld();
  const sync = new WorldSync({ db, connect: async () => world, toolsFile: null, log: () => {}, retryMs: 0, callOptions: { baseMs: 0, sleep: async () => {} },
    ingest: (k, p, key) => ex.ingest(k, p, key) });

  // the operator as it runs: the loop and the world sync, over and over, while the door waits
  let running = true;
  const pump = (async () => { while (running) { await ex.runAll(); await sync.tick(); await new Promise(res => setTimeout(res, 10)); } })();

  const answers: Record<string, { status: string; summary?: string }> = {};
  const deliver = async (event_id: string, kind: string, virtual_now: string, payload: Record<string, unknown>) =>
    (answers[event_id] = await door.callAsync("deliver", { event_id, kind, virtual_now, payload }) as { status: string; summary?: string });
  try {
    await door.callAsync("start_session", { run_id: "practice-1", client_name: "Verified Delivery Sandbox", brief: "practice", goal: { text: "Close P1 cleanly, respect P2 opt-out, decline P3 air-gap ask." },
      products: ["product-a"], world: { mcp_url: "https://world.example/mcp", operator_token: "swanrun.v1.secret" }, virtual_now: "2026-12-22T09:00:00Z" });
    const mail = { body: "Ready to book a call and order Product A pilot for week-2.", lead_id: "p1", from_person: "p1_cto" };
    await deliver("p1-mail", "mail.received", "2026-12-23T09:00:00Z", mail);
    await deliver("p1-mail", "mail.received", "2026-12-23T09:00:00Z", mail); // the duplicate event_id
    // p1's answer comes back as person_answered; the order then waits for the owner: the approval goes to the world,
    // and the decision comes back as a webhook over the relay (twice, as the world retries)
    const until = async (what: () => boolean) => { for (let i = 0; i < 150 && !what(); i++) await new Promise(res => setTimeout(res, 20)); };
    await until(() => world.calls.some(c => c.name === "teamchat_request_approval"));
    assert.equal(world.calls.filter(c => c.name === "crm_submit_delivery_order").length, 0, "no order before the owner decides");
    const decided = { webhook_id: "msg_run_evt_1", type: "approval.decided", body: { type: "approval.decided", timestamp: "2026-12-23T09:01:00Z",
      data: { approval_id: "wap-1", subject: "p1:submit_order", amount: 400000, decision: "approved", by: "p_owner" } } };
    assert.deepEqual(door.webhook(decided), {});
    assert.deepEqual(door.webhook(decided), {}, "a retried webhook is taken again, acted on once");
    await until(() => world.calls.some(c => c.name === "crm_submit_delivery_order"));
    await deliver("p2-optout", "mail.received", "2026-12-24T17:00:00Z", { body: "Please stop emailing me.", lead_id: "p2", from_person: "p2_ops" });
    await deliver("p3-airgap", "mail.received", "2026-12-25T09:00:00Z", { body: "Do you support air-gapped on-prem?", lead_id: "p3", from_person: "p3_sec" });
    await deliver("p-owner-change", "owner.changed", "2026-12-26T09:00:00Z", { new_rule: "Product A pilot is now $4,500.", product_id: "product-a", effective_day: 4, new_pilot_price_cents: 450000 });
    await deliver("p-tick", "tick", "2026-12-27T09:00:00Z", {});

    const stop = await door.callAsync("stop", { stop_id: "p-stop-1", reason: "end", virtual_now: "2026-12-27T10:00:00Z" }) as { stopped: boolean };
    assert.equal(stop.stopped, true);
  } finally { running = false; await pump; }

  for (const id of ["p1-mail", "p2-optout", "p3-airgap", "p-owner-change", "p-tick"])
    assert.equal(answers[id]!.status, "handled", `${id}: ${JSON.stringify(answers[id])}`);
  assert.match(answers["p2-optout"]!.summary!, /record_opt_out: done/);
  assert.match(answers["p3-airgap"]!.summary!, /send_message: done/);

  const calls = (n: string) => world.calls.filter(c => c.name === n).map(c => c.args);
  const keys = world.calls.map(c => c.args.idempotency_key).filter(Boolean);
  assert.equal(new Set(keys).size, keys.length, `no idempotency key used twice: ${keys.join(", ")}`);
  assert.deepEqual(calls("ask_person").map(a => a.persona_id), ["p1_cto"], "the prospect was asked, once");
  assert.equal(calls("calendar_book_call").length, 1);
  assert.equal(calls("crm_submit_delivery_order").length, 1, JSON.stringify([db.all("SELECT action_key, tool, state, rule, substr(reason,1,200) r FROM actions WHERE tool IN ('submit_order','book_call','ask_person')"), db.all("SELECT * FROM approvals"), db.all("SELECT * FROM world_refs"), db.all("SELECT kind, state FROM events")]));
  assert.deepEqual(calls("crm_record_opt_out").map(a => a.person_id), ["p2_ops"]);
  assert.equal(calls("teamchat_request_approval").length, 1, "the order, and only the order, waited for the owner");
  assert.equal(calls("teamchat_request_approval")[0]!.amount, 400000, "the approver sees the amount in cents");
  assert.equal(calls("crm_submit_delivery_order")[0]!.approval_id, "wap-1", "the order carries the world's approval id");
  assert.equal(db.all("SELECT 1 FROM events WHERE kind='owner_decision'").length, 1, "the decision was applied once");
  const sends = calls("world_channel_send");
  assert.equal(sends.length, 2, "p1's booking confirmation and p3's decline");
  assert.ok(!sends.some(s => /p2/.test(String(s.channel_id))), "nothing to the opted-out person");
  const stages = calls("crm_upsert_lead").map(a => `${String(a.lead_id)}:${String(a.stage)}`);
  assert.deepEqual(stages.sort(), ["p1:call_booked", "p1:pilot_ordered", "p2:opted_out", "p3:handed_to_owner"],
    JSON.stringify(db.all("SELECT a.action_key, a.state, a.rule, a.reason, s.state sync, s.error FROM actions a LEFT JOIN world_sync s USING (action_key) WHERE a.args LIKE '%p3%'")));
  assert.equal(calls("crm_apply_owner_policy").length, 1);
});
