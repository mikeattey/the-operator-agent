// The parity replay on a run made here (graded runs are a hold-out and are not in the repository): a run under the
// loop engine, with an owner's approval, an opt-out that wins over it and a delegation, is replayed from its saved
// state through both engines, and the action logs match each other and the original.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Db } from "./db.js";
import { Executor } from "./executor.js";
import { ScriptedModel, type ProposedAction } from "./model.js";
import { compare, originalActions, replay } from "./parity.js";
import { loadRegistry } from "./registry/load.js";
import { Tracer } from "./trace.js";
import { addProspect } from "./tools.js";

const reg = loadRegistry(resolve(import.meta.dirname, ".."));
const send = (person: string, step: string): ProposedAction => ({
  tool: "send_message", reason: "outreach",
  args: { person_id: person, to: `${person}@sandbox.test`, subject: "Hello", body: "Hi", step },
});

async function savedRun(): Promise<string> {
  const path = join(mkdtempSync(join(tmpdir(), "parity-")), "run.db");
  const db = new Db(path);
  let t = Date.parse("2026-12-28T09:00:00Z");
  db.clock = () => new Date(t).toISOString();
  for (const [person, company] of [["p1", "acme"], ["p2", "bolt"]]) addProspect(db, person, company, "research");
  const model = new ScriptedModel((agent, ctx) => {
    if (agent.id === "lead") return [{ tool: "delegate", reason: "hand the follow-up to outreach", args: { agent: "outreach", task: "write to p2", person_id: "p2", company_id: "bolt" } }];
    if (agent.id === "conversation") return [{ tool: "record_opt_out", reason: "asked to stop", args: { person_id: "p1", source_message: "in-7" } }];
    return [send(ctx.sections.some(s => s.text.includes("p2")) ? "p2" : "p1", "first")];
  });
  const ex = new Executor({ db, reg, model, tracer: new Tracer(null), engine: "loop" });
  ex.ingest("followup_due", { agent: "outreach", person_id: "p1" }, "fu:p1:1");
  await ex.runAll();
  t += 60_000;
  ex.ingest("goal_set", { agent: "lead", text: "follow up with bolt" }, "goal:1");
  await ex.runAll();
  t += 60_000;
  ex.ingest("reply_received", { agent: "conversation", person_id: "p1", text: "unsubscribe" }, "in-7");
  await ex.runAll();
  t += 60_000;
  for (const ap of db.all<{ approval_id: string }>("SELECT approval_id FROM approvals WHERE state='pending'")) ex.ownerDecision(ap.approval_id, "approved");
  await ex.runAll();
  db.close();
  return path;
}

test("parity replay: a saved run gives the same action log under both engines, and the same as the original", async () => {
  const path = await savedRun();
  const original = originalActions(path);
  assert.ok(original.length >= 3, `the saved run has actions (${original.length})`);
  assert.ok(original.some(a => a.tool === "delegate"), "including one that makes an event");

  const loop = await replay(path, "loop");
  const graph = await replay(path, "langgraph");
  for (const r of [loop, graph]) {
    assert.deepEqual(r.misses, [], `${r.engine}: every turn found its saved answer`);
    assert.ok(r.runs.every(x => x.state === "done"), `${r.engine}: every run finished`);
  }
  const engines = compare(loop.actions, graph.actions);
  assert.deepEqual([engines.onlyA, engines.onlyB, engines.differ], [[], [], []], "loop and langgraph agree");
  const vsOriginal = compare(original, loop.actions);
  assert.deepEqual([vsOriginal.onlyA, vsOriginal.onlyB, vsOriginal.differ], [[], [], []], "the replay matches the original");
  assert.equal(loop.model_calls, graph.model_calls, "the same number of model calls");
});
