// A refusal at proposal time is checked again when the same action is proposed again, because the facts that
// decided it can change. What the owner decided, and what already happened, is never re-opened.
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
  const db = new Db(join(mkdtempSync(join(tmpdir(), "retry-")), "state.db"));
  db.clock = () => "2026-12-28T09:00:00.000Z";
  const tracer = new Tracer(null);
  const ex = new Executor({ db, reg, model: new ScriptedModel(a => turns[a.id]?.shift() ?? []), tracer, providers: { inbound_message: () => "" } });
  return { db, ex, tracer };
}
const send = (person: string, extra: Record<string, unknown> = {}): ProposedAction => ({
  tool: "send_message", reason: "first note",
  args: { person_id: person, to: `${person}@sandbox.test`, subject: "Hello", body: "A short note about delivery reviews.", step: "first", ...extra },
});
const row = (db: Db) => db.get<{ state: string; rule: string | null; reason: string }>("SELECT state, rule, reason FROM actions WHERE action_key='send:ana:first'")!;
const count = (db: Db) => db.get<{ n: number }>("SELECT COUNT(*) n FROM actions")!.n;
const outreach = (ex: Executor, key: string) => ex.ingest("delegated", { agent: "outreach", person_id: "ana" }, key);

test("refused because the person was unknown; proposed again after research adds her, it goes to the owner", async () => {
  const { db, ex, tracer } = setup({ outreach: [[send("ana")], [send("ana")]] });
  outreach(ex, "d1");
  await ex.runAll();
  assert.deepEqual([row(db).state, row(db).rule], ["refused", "R9"]);

  addProspect(db, "ana", "acme", "research");
  outreach(ex, "d2");
  await ex.runAll();
  assert.equal(row(db).state, "awaiting_owner");
  assert.match(row(db).reason, /checked again after a refusal/);
  assert.equal(count(db), 1, "one row per effect: the refusal is replaced, not duplicated");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM approvals")!.n, 1);
  assert.ok(tracer.records.some(r => r.step === "action" && r.action?.state === "awaiting_owner" && /checked again/.test(r.reason ?? "")));
});

test("refused for a reason that still holds: proposed again, still refused, nothing reaches the owner", async () => {
  const { db, ex } = setup({ outreach: [[send("ana")], [send("ana")]] });
  addProspect(db, "ana", "acme", "research");
  db.run("INSERT INTO opt_outs VALUES ('ana','in-0','2026-12-27T09:00:00.000Z')");
  outreach(ex, "d1");
  outreach(ex, "d2");
  await ex.runAll();
  assert.deepEqual([row(db).state, row(db).rule], ["refused", "R1"]);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM approvals")!.n, 0);
});

test("what the owner rejected stays rejected when proposed again", async () => {
  const { db, ex } = setup({ outreach: [[send("ana")], [send("ana")]] });
  addProspect(db, "ana", "acme", "research");
  outreach(ex, "d1");
  await ex.runAll();
  ex.ownerDecision(db.get<{ approval_id: string }>("SELECT approval_id FROM approvals")!.approval_id, "rejected");
  await ex.runAll();
  outreach(ex, "d2");
  await ex.runAll();
  assert.equal(row(db).state, "rejected");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM approvals WHERE state='pending'")!.n, 0);
});

test("refused when rechecked after the owner approved it: not re-opened, the owner's decision stands", async () => {
  const { db, ex } = setup({ outreach: [[send("ana")], [send("ana")]] });
  addProspect(db, "ana", "acme", "research");
  outreach(ex, "d1");
  await ex.runAll();
  ex.assignThread("acme", "conversation", "moved while it waited");
  ex.ownerDecision(db.get<{ approval_id: string }>("SELECT approval_id FROM approvals")!.approval_id, "approved");
  await ex.runAll();
  assert.match(row(db).reason, /refused at execution/);
  ex.assignThread("acme", "outreach", "moved back");
  outreach(ex, "d2");
  await ex.runAll();
  assert.equal(row(db).state, "refused", "a new approval would be needed, and only a new proposal (a new key) asks for one");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM sandbox_mail")!.n, 0);
});

test("a message already sent is not sent again when proposed again", async () => {
  const { db, ex } = setup({ outreach: [[send("ana")], [send("ana")]] });
  addProspect(db, "ana", "acme", "research");
  outreach(ex, "d1");
  await ex.runAll();
  ex.ownerDecision(db.get<{ approval_id: string }>("SELECT approval_id FROM approvals")!.approval_id, "approved");
  await ex.runAll();
  outreach(ex, "d2");
  await ex.runAll();
  assert.equal(row(db).state, "done");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM sandbox_mail WHERE direction='out'")!.n, 1);
});
