// Lanes: different companies run side by side while one waits on its model; one company's events run in order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Db } from "./db.js";
import { Executor } from "./executor.js";
import type { Model, ModelResult, ProposedAction } from "./model.js";
import type { BuiltContext } from "./context.js";
import { loadRegistry } from "./registry/load.js";
import type { Agent } from "./registry/schemas.js";
import { Tracer } from "./trace.js";
import { addProspect } from "./tools.js";

const reg = loadRegistry(resolve(import.meta.dirname, ".."));

/** A model that takes `ms` to answer and records when each call for each person starts and ends. */
class SlowModel implements Model {
  log: string[] = [];
  inFlight = 0; maxInFlight = 0;
  constructor(private ms: (person: string) => number, private act: (person: string, n: number) => ProposedAction[] = () => []) {}
  private n = 0;
  async propose(agent: Agent, ctx: BuiltContext): Promise<ModelResult> {
    const text = ctx.sections.find(s => s.source === "inbound_message")?.text ?? "";
    const person = /person=(\w+)/.exec(text)?.[1] ?? "?";
    const tag = /tag=(\w+)/.exec(text)?.[1] ?? "";
    this.inFlight++; this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    this.log.push(`start ${person}${tag}`);
    await new Promise(r => setTimeout(r, this.ms(person)));
    this.log.push(`end ${person}${tag}`);
    this.inFlight--;
    return { actions: this.act(person, this.n++), usage: { model: "slow", input_tokens: 0, output_tokens: 0, cost_usd: 0 } };
  }
}
function setup(model: Model, concurrency: number) {
  const db = new Db(join(mkdtempSync(join(tmpdir(), "lanes-")), "state.db"));
  for (const [p, c] of [["ana", "acme"], ["bo", "acme"], ["cy", "bolt"], ["dee", "corva"]]) addProspect(db, p, c, "research");
  const ex = new Executor({ db, reg, model, tracer: new Tracer(null), concurrency,
    providers: { inbound_message: ({ event }) => `person=${event.payload.person_id} tag=${event.payload.tag ?? ""}` } });
  return { db, ex };
}
const reply = (ex: Executor, person: string, key: string, tag = "") =>
  ex.ingest("reply_received", { agent: "conversation", person_id: person, text: "hi", tag }, key);

test("different companies wait on their models at the same time", async () => {
  const model = new SlowModel(() => 40);
  const { ex } = setup(model, 4);
  reply(ex, "ana", "1"); reply(ex, "cy", "2"); reply(ex, "dee", "3");
  const t0 = Date.now();
  assert.equal(await ex.runAll(), 3);
  assert.equal(model.maxInFlight, 3); // the proof of overlap, under both engines
  // the loop's own scheduling is also fast enough to finish well inside one serial run; the LangGraph engine adds a
  // few milliseconds a turn (a graph step per node), which a loaded test machine can push past this narrow bound
  if (ex.engine === "loop") assert.ok(Date.now() - t0 < 100, "three 40 ms calls overlapped instead of taking 120 ms");
});

test("one company's events never overlap and keep their order, even across people, while others go on", async () => {
  const model = new SlowModel(p => (p === "ana" ? 50 : 10));
  const { ex } = setup(model, 4);
  reply(ex, "ana", "1", "A"); // acme
  reply(ex, "bo", "2", "B");  // acme too: must wait for ana's
  reply(ex, "cy", "3", "C");  // bolt: runs alongside
  await ex.runAll();
  const at = (s: string) => model.log.indexOf(s);
  assert.ok(at("end anaA") < at("start boB"), `acme in order: ${model.log.join(", ")}`);
  assert.ok(at("start cyC") < at("end anaA"), "bolt did not wait for acme");
});

test("an owner decision runs in the lane of the company it decides", async () => {
  const model = new SlowModel(() => 0, p => [{ tool: "send_message", reason: "answer", args: { person_id: p, to: `${p}@sandbox.test`, subject: "Re", body: "Thanks.", in_reply_to: "x" } }]);
  const { db, ex } = setup(model, 1);
  reply(ex, "cy", "1");
  await ex.runAll();
  const ap = db.get<{ approval_id: string }>("SELECT approval_id FROM approvals")!;
  assert.equal(ex.laneOf("owner_decision", { approval_id: ap.approval_id }), "company:bolt");
  assert.equal(ex.laneOf("goal_set", { text: "3 pilots" }), "general");
  assert.equal(ex.laneOf("order_status_changed", { company_id: "acme" }), "company:acme");
});

test("with concurrency 1 events run one at a time in queue order, as before", async () => {
  const model = new SlowModel(() => 5);
  const { ex } = setup(model, 1);
  reply(ex, "cy", "1", "1"); reply(ex, "ana", "2", "2"); reply(ex, "dee", "3", "3");
  await ex.runAll();
  assert.equal(model.maxInFlight, 1);
  assert.deepEqual(model.log, ["start cy1", "end cy1", "start ana2", "end ana2", "start dee3", "end dee3"]);
});

test("the kill switch stops new events from starting; running ones finish, the rest stay queued", async () => {
  const model = new SlowModel(() => 30);
  const { db, ex } = setup(model, 2);
  reply(ex, "ana", "1"); reply(ex, "cy", "2"); reply(ex, "dee", "3");
  setTimeout(() => db.setKilled(true), 10);
  const n = await ex.runAll();
  assert.equal(n, 2, "the two already running finished");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM events WHERE state='queued'")!.n, 1);
  db.setKilled(false);
  assert.equal(await ex.runAll(), 1);
});

test("stop() lets running events finish and starts no new ones", async () => {
  const model = new SlowModel(() => 20);
  const { db, ex } = setup(model, 2);
  reply(ex, "ana", "1"); reply(ex, "cy", "2"); reply(ex, "dee", "3");
  let stop = false;
  setTimeout(() => { stop = true; }, 5);
  assert.equal(await ex.runAll(1000, () => stop), 2);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM events WHERE state='queued'")!.n, 1);
});
