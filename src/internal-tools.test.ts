// The tools that act inside our own system: delegate, report_to_owner, request_owner_approval, hand_to_owner,
// book_call (R14), update_pipeline_stage, read_memory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Db } from "./db.js";
import { Executor } from "./executor.js";
import { ScriptedModel, type ProposedAction } from "./model.js";
import { loadRegistry, registrySource, type Registry } from "./registry/load.js";
import { Tracer } from "./trace.js";
import { addProspect } from "./tools.js";

const REPO = resolve(import.meta.dirname, "..");
const SLOTS = ["2026-12-28T08:00:00Z", "2026-12-29T10:00:00Z", "2026-12-29T11:00:00Z"]; // the first is already past

/** A registry copy whose owner has open slots. */
function withSlots(): () => Registry {
  const root = mkdtempSync(join(tmpdir(), "reg-"));
  for (const d of ["registry", "prompts", "skills"]) cpSync(join(REPO, d), join(root, d), { recursive: true });
  const edit = (f: string, from: string, to: string) => { const p = join(root, f); writeFileSync(p, readFileSync(p, "utf8").replace(from, to)); };
  edit("registry/repos.yaml", "path: ../../Week2/harness", `path: ${resolve(REPO, "../../Week2/harness")}`);
  edit("registry/owners/owner-dev.yaml", "open_slots: []", `open_slots: [${SLOTS.map(s => `"${s}"`).join(", ")}]`);
  return registrySource(root);
}
function setup(turns: Record<string, ProposedAction[][]>, reg: Registry | (() => Registry) = loadRegistry(REPO)) {
  const db = new Db(join(mkdtempSync(join(tmpdir(), "tools-")), "state.db"));
  db.clock = () => "2026-12-28T09:00:00.000Z";
  const called: string[] = [];
  const ex = new Executor({ db, reg, tracer: new Tracer(null), model: new ScriptedModel(a => { called.push(a.id); return turns[a.id]?.shift() ?? []; }),
    providers: { inbound_message: ({ event }) => String(event.payload.text ?? "") } });
  for (const [p, c] of [["ana", "acme"], ["cy", "bolt"]]) addProspect(db, p, c, "research");
  return { db, ex, called };
}
const act = (tool: string, args: Record<string, unknown>, reason = "test"): ProposedAction => ({ tool, args, reason });
const rows = (db: Db, tool: string) => db.all<{ state: string; rule: string | null; reason: string; result: string | null }>("SELECT state, rule, reason, result FROM actions WHERE tool=? ORDER BY created_at, rowid", tool);
const notices = (db: Db) => db.all<{ text: string }>("SELECT text FROM owner_notices ORDER BY notice_id").map(r => r.text);
const wake = (ex: Executor, agent: string, key: string, extra: Record<string, unknown> = {}) => ex.ingest("delegated", { agent, ...extra }, key);

test("delegate: lead hands research a task as an event; not to itself, not to an unknown agent", async () => {
  const { db, ex, called } = setup({ lead: [[
    act("delegate", { agent: "research", task: "Find two teams with a review backlog", company_id: "acme" }),
    act("delegate", { agent: "lead", task: "loop" }),
    act("delegate", { agent: "sales-bot", task: "?" }),
  ]] });
  ex.ingest("goal_set", { agent: "lead", text: "6 calls in 4 weeks" }, "g1");
  await ex.runAll();
  assert.deepEqual(rows(db, "delegate").map(r => r.state), ["done", "failed", "failed"]);
  assert.match(rows(db, "delegate")[1].result!, /cannot delegate to itself/);
  assert.match(rows(db, "delegate")[2].result!, /no agent sales-bot/);
  const ev = JSON.parse(db.get<{ payload: string }>("SELECT payload FROM events WHERE kind='delegated'")!.payload);
  assert.deepEqual([ev.agent, ev.from, ev.text], ["research", "lead", "Find two teams with a review backlog"]);
  assert.deepEqual(called, ["lead", "research"]);
});

test("report_to_owner: the report lands in the owner's notices", async () => {
  const { db, ex } = setup({ lead: [[act("report_to_owner", { subject: "Week 1", body: "3 contacted, 1 reply, 0 calls. Need open slots." })]] });
  wake(ex, "lead", "d1");
  await ex.runAll();
  assert.deepEqual(notices(db), ["Report from lead: Week 1\n3 contacted, 1 reply, 0 calls. Need open slots."]);
});

test("request_owner_approval: the question waits in the queue; the answer comes back to the agent that asked, once", async () => {
  const { db, ex, called } = setup({ research: [[act("request_owner_approval", { question: "Bolt runs 3 repos; is one pilot per repo fine?", person_id: "cy" })], []] });
  wake(ex, "research", "d1");
  await ex.runAll();
  const ap = db.get<{ approval_id: string; summary: string }>("SELECT approval_id, summary FROM approvals WHERE state='pending'")!;
  assert.equal(ap.summary, "Question from research: Bolt runs 3 repos; is one pilot per repo fine?");
  ex.ownerDecision(ap.approval_id, "approved", "yes, one per repo");
  ex.ownerDecision(ap.approval_id, "rejected");
  await ex.runAll();
  const answer = JSON.parse(db.get<{ payload: string }>("SELECT payload FROM events WHERE kind='owner_answer'")!.payload);
  assert.deepEqual([answer.agent, answer.answer], ["research", "yes"]);
  assert.match(answer.text, /answered yes to: Bolt runs 3 repos.*Note: yes, one per repo/);
  assert.equal(db.get<{ state: string }>("SELECT state FROM approvals WHERE approval_id=?", ap.approval_id)!.state, "approved", "the second answer was ignored");
  assert.deepEqual(called, ["research", "research"]);
});

test("hand_to_owner: the owner holds the thread; agents are refused, and replies come to the owner, not an agent", async () => {
  const { db, ex, called } = setup({
    conversation: [[act("hand_to_owner", { person_id: "ana", reason: "asks about a contract only the owner can sign" })],
      [act("send_message", { person_id: "ana", to: "ana@sandbox.test", subject: "Re", body: "Back to you.", in_reply_to: "in-3" })]],
    outreach: [[act("send_message", { person_id: "ana", to: "ana@sandbox.test", subject: "Hello", body: "A note.", step: "first" })]],
  });
  ex.ingest("reply_received", { agent: "conversation", person_id: "ana", text: "Can we sign an MSA first?" }, "in-1");
  wake(ex, "outreach", "d1", { person_id: "ana" });
  ex.ingest("reply_received", { agent: "conversation", person_id: "ana", text: "Any news on the MSA?" }, "in-2");
  await ex.runAll();
  assert.equal(db.get<{ agent_id: string }>("SELECT agent_id FROM company_threads WHERE company_id='acme'")!.agent_id, "owner");
  assert.deepEqual([rows(db, "send_message")[0].state, rows(db, "send_message")[0].rule], ["refused", "R9"]);
  assert.match(rows(db, "send_message")[0].reason, /owned by owner/);
  assert.deepEqual(called, ["conversation", "outreach"], "the second reply woke no agent");
  assert.ok(notices(db).some(n => n.startsWith("conversation did hand_to_owner")));
  assert.ok(notices(db).some(n => n === 'A reply from ana (acme) is yours: the thread was handed to you. "Any news on the MSA?"'));

  ex.assignThread("acme", "conversation", "MSA signed, carry on");
  ex.ingest("reply_received", { agent: "conversation", person_id: "ana", text: "Signed. Next?" }, "in-3");
  await ex.runAll();
  assert.equal(rows(db, "send_message").at(-1)!.state, "awaiting_owner");
});

test("book_call (R14): only the owner's open future slots, each once; the invite goes out, the stage moves, the owner is told", async () => {
  const invite = (person: string, slot: string) => act("book_call", { person_id: person, to: `${person}@sandbox.test`, slot, subject: "Call", body: `30 minutes at ${slot}.` });
  const { db, ex } = setup({ conversation: [[
    invite("ana", "2026-12-29T09:00:00Z"), // not open
    invite("ana", SLOTS[0]),               // past
    invite("ana", SLOTS[1]),               // ok
  ], [invite("cy", SLOTS[1])]] }, withSlots());
  ex.ingest("reply_received", { agent: "conversation", person_id: "ana", text: "Let's talk." }, "in-1");
  ex.ingest("reply_received", { agent: "conversation", person_id: "cy", text: "Same slot?" }, "in-2");
  await ex.runAll();
  const r = rows(db, "book_call");
  assert.deepEqual(r.map(x => `${x.state}:${x.rule ?? ""}`), ["refused:R14", "refused:R14", "done:", "refused:R14"]);
  assert.match(r[0].reason, /is not one of the owner's open slots/);
  assert.match(r[1].reason, /is in the past/);
  assert.match(r[3].reason, /already booked \(ana\)/);
  assert.deepEqual({ ...db.get("SELECT slot, person_id, company_id FROM calls")! }, { slot: "2026-12-29T10:00:00.000Z", person_id: "ana", company_id: "acme" });
  assert.equal(db.get<{ stage: string }>("SELECT stage FROM pipeline WHERE person_id='ana'")!.stage, "call_booked");
  assert.equal(db.all("SELECT 1 FROM sandbox_mail WHERE direction='out'").length, 1);
  assert.ok(notices(db).some(n => n.startsWith("conversation did book_call")));
  const promise = db.get<{ scope: string; key: string; value: string }>("SELECT scope, key, value FROM memory WHERE kind='commitment' AND subject='person:ana' AND status='active'")!;
  assert.deepEqual({ ...promise }, { scope: "work", key: "call:2026-12-29T10:00:00.000Z", value: "call booked for 2026-12-29T10:00:00.000Z with acme; the owner holds this slot" },
    "the booking is recorded as a commitment by code, not left to the model");
});

test("book_call with no open slots is refused, pointing to the owner", async () => {
  const { db, ex } = setup({ conversation: [[act("book_call", { person_id: "ana", to: "ana@sandbox.test", slot: SLOTS[1], subject: "Call", body: "x" })]] });
  ex.ingest("reply_received", { agent: "conversation", person_id: "ana", text: "Call?" }, "in-1");
  await ex.runAll();
  assert.match(rows(db, "book_call")[0].reason, /the owner has no open slots: hand to the owner instead/);
});

test("update_pipeline_stage and read_memory: known prospects and stages only; memory read within the agent's scopes", async () => {
  const { db, ex } = setup({ conversation: [[
    act("update_pipeline_stage", { person_id: "ana", stage: "qualified", reason: "team of 6, 40 PRs a week" }),
    act("update_pipeline_stage", { person_id: "zed", stage: "qualified", reason: "?" }),
    act("update_pipeline_stage", { person_id: "ana", stage: "signed-ish", reason: "?" }),
    act("read_memory", { scope: "prospect", subject: "person:ana" }),
    act("read_memory", { scope: "work", subject: "person:ana" }),
  ]] });
  ex.memory.write({ scope: "prospect", subject: "person:ana", kind: "fact", key: "team", value: "6 engineers", source: "in-0", written_by: "research" });
  ex.ingest("reply_received", { agent: "conversation", person_id: "ana", text: "We are 6." }, "in-1");
  await ex.runAll();
  assert.deepEqual(rows(db, "update_pipeline_stage").map(r => r.state), ["done", "failed", "failed"]);
  assert.equal(db.get<{ stage: string; reason: string }>("SELECT stage, reason FROM pipeline WHERE person_id='ana'")!.stage, "qualified");
  const reads = rows(db, "read_memory");
  assert.deepEqual(reads.map(r => r.state), ["done", "failed"]);
  assert.deepEqual(JSON.parse(reads[0].result!).entries, [{ kind: "fact", key: "team", value: "6 engineers" }]);
});
