// The LangGraph engine on its own terms: the owner's pause is a real interrupt() resumed with Command, a resume with
// nothing paused carries on from the runs row, and after a crash the action log (not the graph checkpoint) decides
// what was done. The whole suite also runs under this engine (OPERATOR_ENGINE=langgraph npm test).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Db } from "./db.js";
import { CrashError, Executor, type Engine } from "./executor.js";
import { buildTurnGraph } from "./graph.js";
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
const send = (person: string): ProposedAction => ({
  tool: "send_message", reason: "first outreach",
  args: { person_id: person, to: `${person}@sandbox.test`, subject: "Hello", body: "Hi", step: "first" },
});
const outbound = (db: Db) => db.get<{ n: number }>("SELECT COUNT(*) n FROM sandbox_mail WHERE direction='out'")!.n;
const pending = (db: Db) => db.all<{ approval_id: string; run_id: string }>("SELECT approval_id, run_id FROM approvals WHERE state='pending'");
const runState = (db: Db) => db.get<{ state: string }>("SELECT state FROM runs")!.state;

function setup(script: () => ProposedAction[], engine: Engine = "langgraph", path?: string) {
  const file = path ?? join(mkdtempSync(join(tmpdir(), "graph-")), "state.db");
  const db = new Db(file);
  const t = Date.parse("2026-12-28T09:00:00Z");
  db.clock = () => new Date(t).toISOString();
  for (const [person, company] of [["p1", "acme"], ["p2", "bolt"]]) addProspect(db, person, company, "research");
  const model = new ScriptedModel(() => script());
  const ex = new Executor({ db, reg, model, tracer: new Tracer(null), providers, engine });
  return { db, ex, model, path: file };
}

test("LangGraph engine: a held send pauses the graph at await_owner (interrupt), and the decision resumes it with Command", async () => {
  const { db, ex, model } = setup(() => [send("p1")]);
  ex.ingest("delegated", { agent: "outreach", person_id: "p1" }, "d1");
  await ex.runAll();
  const [ap] = pending(db);
  assert.equal(runState(db), "waiting_owner");
  const graph = buildTurnGraph(ex, db); // the same checkpoint table: read where the turn's graph stands
  const paused = await graph.getState({ configurable: { thread_id: ap.run_id } });
  assert.deepEqual(paused.next, ["await_owner"], "the graph is paused at the owner's node");
  assert.equal(paused.tasks[0]?.interrupts.length, 1, "by a real interrupt()");
  assert.equal(outbound(db), 0);

  ex.ownerDecision(ap.approval_id, "approved");
  await ex.runAll();
  assert.equal(outbound(db), 1, "sent once, after the decision");
  assert.equal(runState(db), "done");
  assert.equal(model.calls, 1, "the resume did not call the model again");
  const after = await graph.getState({ configurable: { thread_id: ap.run_id } });
  assert.deepEqual(after.next, [], "nothing left to run");
});

test("LangGraph engine: a decision for a turn the loop engine started carries on from the runs row", async () => {
  const a = setup(() => [send("p1")], "loop");
  a.ex.ingest("delegated", { agent: "outreach", person_id: "p1" }, "d1");
  await a.ex.runAll();
  const [ap] = pending(a.db);
  a.db.close();

  const b = setup(() => [send("p1")], "langgraph", a.path); // a new process, on the other engine
  b.ex.ownerDecision(ap.approval_id, "approved");
  await b.ex.runAll();
  assert.equal(outbound(b.db), 1);
  assert.equal(runState(b.db), "done");
});

test("LangGraph engine: after a crash the action log decides, even with the graph's checkpoints gone", async () => {
  const s = setup(() => [send("p1")]);
  s.ex.ingest("delegated", { agent: "outreach" }, "d1");
  await s.ex.runAll();
  s.ex.ownerDecision(pending(s.db)[0].approval_id, "approved");
  s.ex.faults.crashAfterEffect = "send_message";
  await assert.rejects(s.ex.runAll(), CrashError);
  assert.equal(outbound(s.db), 1, "the message left before the crash");
  s.db.run("DELETE FROM graph_checkpoints"); // the graph's record is lost; ours is not
  s.db.run("DELETE FROM graph_writes");
  s.db.close();

  const t = setup(() => [send("p1")], "langgraph", s.path);
  assert.equal(t.ex.recover(), 1);
  await t.ex.runAll();
  assert.equal(outbound(t.db), 1, "not sent again");
  assert.equal(t.db.get<{ state: string }>("SELECT state FROM actions")!.state, "done");
  assert.equal(runState(t.db), "done");
  assert.equal(t.model.calls, 0, "the new process did not call the model: the runs row had its answer");
});

test("LangGraph engine: a crash after the model answers restarts the graph without a second model call", async () => {
  const s = setup(() => [{ tool: "record_opt_out", reason: "x", args: { person_id: "p2", source_message: "m" } }]);
  s.ex.faults.crashAfterModel = true;
  s.ex.ingest("reply_received", { agent: "conversation" }, "r1");
  await assert.rejects(s.ex.runAll(), CrashError);
  s.ex.faults.crashAfterModel = false;
  s.ex.recover();
  await s.ex.runAll();
  assert.equal(s.model.calls, 1);
  assert.equal(s.db.get<{ n: number }>("SELECT COUNT(*) n FROM opt_outs")!.n, 1);
  assert.equal(runState(s.db), "done");
});
