// R9 through a pilot: when a pilot order event arrives, the company's thread passes to pilot delivery, which keeps
// it for the pilot; the customer's replies go to it; it tells the customer of each order status once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Db } from "./db.js";
import { Executor } from "./executor.js";
import { ScriptedModel, type ProposedAction } from "./model.js";
import { loadRegistry } from "./registry/load.js";
import { Tracer } from "./trace.js";
import { addProspect } from "./tools.js";

const reg = loadRegistry(resolve(import.meta.dirname, ".."));
function setup(turns: Record<string, ProposedAction[][]>) {
  const db = new Db(join(mkdtempSync(join(tmpdir(), "pilot-")), "state.db"));
  db.clock = () => "2026-12-28T09:00:00.000Z";
  const tracer = new Tracer(null);
  const called: string[] = [];
  const model = new ScriptedModel(a => { called.push(a.id); return turns[a.id]?.shift() ?? []; });
  const ex = new Executor({ db, reg, model, tracer, providers: { inbound_message: ({ event }) => String(event.payload.text ?? "") } });
  addProspect(db, "ana", "acme", "research");
  return { db, ex, tracer, called };
}
const notify = (status: string): ProposedAction => ({
  tool: "notify_customer", reason: "status changed",
  args: { person_id: "ana", to: "ana@sandbox.test", order_id: "o-1", status, subject: `Your pilot: ${status}`, body: `Your pilot order is ${status}.` },
});
const reply = (body: string): ProposedAction => ({
  tool: "send_message", reason: "answer", args: { person_id: "ana", to: "ana@sandbox.test", subject: "Re: pilot", body, in_reply_to: "in-2" },
});
const owner = (db: Db) => db.get<{ agent_id: string; via: string }>("SELECT agent_id, via FROM company_threads WHERE company_id='acme'")!;
const sent = (db: Db) => db.all<{ subject: string }>("SELECT subject FROM sandbox_mail WHERE direction='out'");
const order = (ex: Executor, status: string, key: string) => ex.ingest("order_status_changed", { order_id: "o-1", status, person_id: "ana" }, key);

test("a pilot order passes the thread to pilot delivery, which tells the customer; conversation can no longer write", async () => {
  const { db, ex, tracer } = setup({ "pilot-delivery": [[notify("placed")]], conversation: [[], [reply("Anything else?")]] });
  ex.ingest("reply_received", { agent: "conversation", person_id: "ana", text: "Yes, let's do the pilot." }, "in-1");
  await ex.runAll();
  assert.equal(owner(db).agent_id, "conversation");

  order(ex, "placed", "o-1:placed");
  await ex.runAll();
  assert.deepEqual([owner(db).agent_id, owner(db).via.startsWith("pilot order o-1")], ["pilot-delivery", true]);
  assert.ok(tracer.records.some(r => /thread with acme now owned by pilot-delivery \(was conversation; pilot order o-1/.test(r.reason ?? "")));
  assert.deepEqual(sent(db).map(m => m.subject), ["Your pilot: placed"], "act_notify: sent, and the owner is told");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM owner_notices WHERE text LIKE 'pilot-delivery did notify_customer%'")!.n, 1);

  ex.ingest("delegated", { agent: "conversation", person_id: "ana" }, "d-late"); // conversation tries to write during the pilot
  await ex.runAll();
  const late = db.get<{ state: string; rule: string; reason: string }>("SELECT state, rule, reason FROM actions WHERE tool='send_message'")!;
  assert.deepEqual([late.state, late.rule], ["refused", "R9"]);
  assert.match(late.reason, /owned by pilot-delivery .*pilot order o-1/);
});

test("during a pilot the customer's replies go to pilot delivery, and they do not pull the thread back", async () => {
  const { db, ex, tracer, called } = setup({ "pilot-delivery": [[notify("placed")], []] });
  order(ex, "placed", "o-1:placed");
  await ex.runAll();
  ex.ingest("reply_received", { agent: "conversation", person_id: "ana", text: "When does it start?" }, "in-2");
  await ex.runAll();
  assert.deepEqual(called, ["pilot-delivery", "pilot-delivery"], "the conversation agent was not woken");
  assert.equal(owner(db).agent_id, "pilot-delivery");
  assert.ok(tracer.records.some(r => r.reason === "reply routed to pilot-delivery: acme is in a pilot"));
});

test("each order status is told once, even when the event is delivered again", async () => {
  const { db, ex } = setup({ "pilot-delivery": [[notify("running")], [notify("running")], [notify("done")]] });
  order(ex, "running", "o-1:running");
  order(ex, "running", "o-1:running:redelivered");
  order(ex, "done", "o-1:done");
  await ex.runAll();
  assert.deepEqual(sent(db).map(m => m.subject), ["Your pilot: running", "Your pilot: done"]);
});

test("after the pilot the owner moves the thread back, and replies go to conversation again", async () => {
  const { db, ex, called } = setup({ "pilot-delivery": [[notify("done")]], conversation: [[reply("Glad it went well. Shall we talk about next steps?")]] });
  order(ex, "done", "o-1:done");
  await ex.runAll();
  ex.assignThread("acme", "conversation", "pilot finished");
  ex.ingest("reply_received", { agent: "conversation", person_id: "ana", text: "That worked well." }, "in-2");
  await ex.runAll();
  assert.equal(called.at(-1), "conversation");
  assert.equal(db.get<{ state: string }>("SELECT state FROM actions WHERE tool='send_message'")!.state, "awaiting_owner");
  assert.deepEqual([owner(db).agent_id, owner(db).via], ["conversation", "owner: pilot finished"], "the reply finds the thread already there");
});
