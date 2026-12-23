// R9: one agent owns the thread with a company at a time, so a company never gets two offers. The first contact
// claims the thread; a reply from the company hands it to the agent that answers replies; the owner can move it.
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
import type { Provider } from "./context.js";

const reg = loadRegistry(resolve(import.meta.dirname, ".."));
const providers: Partial<Record<string, Provider>> = {
  inbound_message: ({ event }) => String(event.payload.text ?? ""),
  prospect_file: ({ event }) => `prospect ${String(event.payload.person_id ?? "")}`,
  offer: () => "offer summary",
};

/** Each agent answers from its own queue of turns, so a test reads as who does what, in order. */
function setup(turns: Record<string, ProposedAction[][]>) {
  const db = new Db(join(mkdtempSync(join(tmpdir(), "r9-")), "state.db"));
  let t = Date.parse("2026-12-28T09:00:00Z");
  db.clock = () => new Date(t).toISOString();
  const tick = (days: number) => { t += days * 86_400_000; };
  const model = new ScriptedModel(agent => turns[agent.id]?.shift() ?? []);
  const tracer = new Tracer(null);
  const ex = new Executor({ db, reg, model, tracer, providers });
  return { db, ex, tracer, tick };
}
const send = (person: string, step = "first", extra: Record<string, unknown> = {}): ProposedAction => ({
  tool: "send_message", reason: "contact",
  args: { person_id: person, to: `${person}@sandbox.test`, subject: "Hello", body: "A short note about delivery reviews.", step, ...extra },
});
const actions = (db: Db) => db.all<{ agent_id: string; tool: string; state: string; rule: string | null; reason: string }>(
  "SELECT agent_id, tool, state, rule, reason FROM actions ORDER BY created_at, rowid");
const owner = (db: Db, company: string) => db.get<{ agent_id: string; via: string }>("SELECT agent_id, via FROM company_threads WHERE company_id=?", company);
const pending = (db: Db) => db.all<{ approval_id: string; action_key: string }>("SELECT approval_id, action_key FROM approvals WHERE state='pending'");

test("a person research has not added cannot be contacted; after add_prospect they can", async () => {
  const { db, ex } = setup({
    outreach: [[send("ana")], [send("ana", "intro")]], // a refused key is never retried, so the retry is a new step
    research: [[{ tool: "add_prospect", reason: "fits", args: { person_id: "ana", company_id: "acme", source: "market-dir" } }]],
  });
  ex.ingest("delegated", { agent: "outreach", person_id: "ana" }, "d1");
  await ex.runAll();
  const [first] = actions(db);
  assert.deepEqual([first.state, first.rule], ["refused", "R9"]);
  assert.match(first.reason, /ana is not a known prospect/);

  ex.ingest("delegated", { agent: "research" }, "d2");
  ex.ingest("delegated", { agent: "outreach", person_id: "ana" }, "d3");
  await ex.runAll();
  assert.equal(db.get<{ company_id: string }>("SELECT company_id FROM prospects WHERE person_id='ana'")!.company_id, "acme");
  assert.ok(ex.memory.current("prospect", "person:ana").some(e => e.key === "company" && e.value === "acme"));
  assert.equal(pending(db).length, 1, "the second attempt waits for the owner like any first message");
  assert.equal(owner(db, "acme")!.agent_id, "outreach");
});

test("a second agent cannot open another thread with the same company, even with a different person", async () => {
  const { db, ex } = setup({
    outreach: [[send("ana")]],
    conversation: [[send("bo", "first")]],
  });
  addProspect(db, "ana", "acme", "research");
  addProspect(db, "bo", "acme", "research");
  ex.ingest("delegated", { agent: "outreach", person_id: "ana" }, "d1");
  ex.ingest("delegated", { agent: "conversation", person_id: "bo" }, "d2");
  await ex.runAll();
  const [a, b] = actions(db);
  assert.deepEqual([a.agent_id, a.state], ["outreach", "awaiting_owner"]);
  assert.deepEqual([b.agent_id, b.state, b.rule], ["conversation", "refused", "R9"]);
  assert.match(b.reason, /the thread with acme is owned by outreach \(since 2026-12-28T09:00:00\.000Z, first contact send:ana:first\)/);
  assert.equal(pending(db).length, 1, "only one offer is ever put to the owner");
});

test("a reply hands the thread to conversation: outreach's waiting follow-up is then refused at execution", async () => {
  const { db, ex, tracer, tick } = setup({
    outreach: [[send("ana")], [send("ana", "followup-1")]],
    conversation: [[send("ana", "x", { in_reply_to: "in-1", body: "Thanks for the reply. Happy to answer questions." })]],
  });
  addProspect(db, "ana", "acme", "research");
  ex.ingest("delegated", { agent: "outreach", person_id: "ana" }, "d1");
  await ex.runAll();
  ex.ownerDecision(pending(db)[0].approval_id, "approved");
  await ex.runAll();
  tick(5); // past the minimum gap between messages (R3)
  ex.ingest("followup_due", { agent: "outreach", person_id: "ana" }, "fu-1"); // the follow-up is drafted and waits
  await ex.runAll();
  const [followup] = pending(db);

  ex.ingest("reply_received", { agent: "conversation", person_id: "ana", text: "What would a pilot look like?" }, "in-1");
  await ex.runAll();
  assert.equal(owner(db, "acme")!.agent_id, "conversation");
  assert.match(owner(db, "acme")!.via, /^reply ev-/);
  assert.ok(tracer.records.some(r => r.step === "control" && /thread with acme now owned by conversation \(was outreach/.test(r.reason ?? "")));

  ex.ownerDecision(followup.approval_id, "approved"); // the owner approves it late, after the reply
  await ex.runAll();
  const fu = db.get<{ state: string; rule: string; reason: string }>("SELECT state, rule, reason FROM actions WHERE action_key='send:ana:followup-1'")!;
  assert.deepEqual([fu.state, fu.rule], ["refused", "R9"]);
  assert.match(fu.reason, /refused at execution: the thread with acme is owned by conversation/);
  const out = db.all<{ body: string }>("SELECT body FROM sandbox_mail WHERE direction='out'");
  assert.equal(out.length, 1, "only the first message went out; the reply is waiting for the owner");
  assert.equal(pending(db).length, 1);
});

test("the owner can move a thread, and the move is traced", async () => {
  const { db, ex, tracer } = setup({
    outreach: [[send("ana")], [send("ana", "followup-1")]],
    conversation: [[send("ana", "x", { in_reply_to: "in-1" })]],
  });
  addProspect(db, "ana", "acme", "research");
  ex.ingest("delegated", { agent: "outreach", person_id: "ana" }, "d1");
  await ex.runAll();
  ex.assignThread("acme", "conversation", "they asked to talk to someone else");
  ex.ingest("followup_due", { agent: "outreach", person_id: "ana" }, "fu-1");
  await ex.runAll();
  assert.equal(owner(db, "acme")!.agent_id, "conversation");
  assert.match(owner(db, "acme")!.via, /^owner: they asked/);
  assert.equal(actions(db).at(-1)!.rule, "R9");
  assert.ok(tracer.records.some(r => /R9: thread with acme now owned by conversation \(was outreach; owner/.test(r.reason ?? "")));
});

test("a person stays at the company research first recorded, and an action naming another company is refused", async () => {
  const { db, ex } = setup({ outreach: [[send("ana", "first", { company_id: "bolt" })]] });
  addProspect(db, "ana", "acme", "research");
  assert.deepEqual(addProspect(db, "ana", "bolt", "outreach"), { added: false, company_id: "acme" });
  ex.ingest("delegated", { agent: "outreach", person_id: "ana" }, "d1");
  await ex.runAll();
  const [a] = actions(db);
  assert.deepEqual([a.state, a.rule], ["refused", "R9"]);
  assert.match(a.reason, /ana works at acme, not bolt/);
  assert.equal(owner(db, "acme"), undefined, "a refused contact claims nothing");
});
