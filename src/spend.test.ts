// R12: the daily model spend cap. Owner cap $3 (owners/owner-dev.yaml), urgent work up to +25%; each agent's own
// budget $0.50 (lead $1.00). Work that waits is deferred, not lost, and released when its cap has room.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Db } from "./db.js";
import { Executor } from "./executor.js";
import type { Model, ModelResult, ProposedAction } from "./model.js";
import { loadRegistry, registrySource, type Registry } from "./registry/load.js";
import type { Agent } from "./registry/schemas.js";
import { recordSpend, spendSummary, spentToday } from "./spend.js";
import { Tracer } from "./trace.js";
import { addProspect } from "./tools.js";

const REPO = resolve(import.meta.dirname, "..");

class CostModel implements Model {
  calls: string[] = [];
  constructor(private cost: number, private act: (agent: Agent) => ProposedAction[] = () => []) {}
  async propose(agent: Agent): Promise<ModelResult> {
    this.calls.push(agent.id);
    return { actions: this.act(agent), usage: { model: "test", input_tokens: 100, output_tokens: 10, cost_usd: this.cost } };
  }
}
function setup(model: Model, reg: Registry | (() => Registry) = loadRegistry(REPO)) {
  const db = new Db(join(mkdtempSync(join(tmpdir(), "spend-")), "state.db"));
  let t = Date.parse("2026-12-28T09:00:00Z");
  db.clock = () => new Date(t).toISOString();
  const tracer = new Tracer(null);
  const ex = new Executor({ db, reg, model, tracer, providers: { inbound_message: () => "" } });
  addProspect(db, "ana", "acme", "research");
  return { db, ex, tracer, nextDay: () => { t += 86_400_000; } };
}
// spend of an earlier turn of this run: its run is in the runs table, as every real model call's is
const spent = (db: Db, usd: number) => {
  db.run("INSERT OR IGNORE INTO runs (run_id, event_id, agent_id, agent_version, state, checkpoint, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
    "earlier", "ev-earlier", "lead", 1, "done", "{}", db.now(), db.now());
  recordSpend(db, { run_id: "earlier", agent_id: "lead" }, { model: "test", input_tokens: 0, output_tokens: 0, cost_usd: usd });
};
const deferred = (db: Db) => db.all<{ scope: string }>("SELECT scope FROM deferred ORDER BY since").map(r => r.scope);
const notices = (db: Db) => db.all<{ text: string }>("SELECT text FROM owner_notices WHERE action_key LIKE 'r12:%'").map(r => r.text);
const followup = (ex: Executor, key: string) => ex.ingest("followup_due", { agent: "outreach", person_id: "ana" }, key);
const reply = (ex: Executor, key: string) => ex.ingest("reply_received", { agent: "conversation", person_id: "ana", text: "hi" }, key);

test("every call's cost is recorded, by day and agent, and the owner sees the day's spend", async () => {
  const model = new CostModel(0.2);
  const { db, ex } = setup(model);
  followup(ex, "f1"); reply(ex, "r1");
  await ex.runAll();
  const rows = db.all<{ agent_id: string; cost_usd: number; day: string }>("SELECT agent_id, cost_usd, day FROM model_spend ORDER BY spend_id");
  assert.deepEqual(rows.map(r => ({ ...r })), [{ agent_id: "outreach", cost_usd: 0.2, day: "2026-12-28" }, { agent_id: "conversation", cost_usd: 0.2, day: "2026-12-28" }]);
  assert.equal(spendSummary(loadRegistry(REPO), db), "model spend today $0.40 of $3.00 (urgent up to $3.75)");
});

test("an agent over its own budget waits; other agents go on", async () => {
  const model = new CostModel(0.3);
  const { db, ex } = setup(model);
  followup(ex, "f1"); followup(ex, "f2"); followup(ex, "f3");
  ex.ingest("delegated", { agent: "research" }, "d1");
  await ex.runAll();
  assert.deepEqual(model.calls, ["outreach", "outreach", "research"], "outreach stopped at $0.60 of $0.50");
  assert.deepEqual(deferred(db), ["agent:outreach"]);
  assert.deepEqual(notices(db), ["R12: outreach spent $0.60 of its $0.50 daily budget; its non-urgent work waits until 00:00 UTC or until its budget is raised"]);
});

test("at the owner's cap non-urgent work waits and the owner is told once; replies go on up to the hard limit", async () => {
  const model = new CostModel(0.5);
  const { db, ex, tracer } = setup(model);
  spent(db, 3.0);
  followup(ex, "f1");
  ex.ingest("delegated", { agent: "research" }, "d1");
  reply(ex, "r1"); reply(ex, "r2"); reply(ex, "r3");
  await ex.runAll();
  assert.deepEqual(model.calls, ["conversation", "conversation"], "two replies answered: $3.00 -> $3.50 -> $4.00, then the hard limit $3.75");
  assert.deepEqual(deferred(db), ["owner", "owner", "owner:urgent"]);
  const n = notices(db);
  assert.equal(n.length, 2, "one notice per cap per day, not one per event");
  assert.match(n[0], /^R12: model spend today \$3\.00 reached your daily cap \$3\.00; non-urgent work waits .* Replies from people go on up to \$3\.75$/);
  assert.match(n[1], /^R12: model spend today \$4\.00 reached the hard limit \$3\.75/);
  assert.ok(tracer.records.some(r => r.step === "control" && /^deferred: R12/.test(r.reason ?? "")));
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM events WHERE state='deferred'")!.n, 3);
});

test("a new day releases the waiting work, in its original order", async () => {
  const model = new CostModel(0.1);
  const { db, ex, nextDay } = setup(model);
  spent(db, 3.0);
  followup(ex, "f1");
  ex.ingest("delegated", { agent: "research" }, "d1");
  await ex.runAll();
  assert.deepEqual(model.calls, []);
  nextDay();
  assert.equal(await ex.runAll(), 2);
  assert.deepEqual(model.calls, ["outreach", "research"]);
  assert.deepEqual(deferred(db), []);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM events WHERE state='done'")!.n, 2);
});

test("the owner raising the cap in the registry releases the work without a restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "reg-"));
  for (const d of ["registry", "prompts"]) cpSync(join(REPO, d), join(root, d), { recursive: true });
  const repos = join(root, "registry/repos.yaml"); // evidence paths point back at the real Week 2 repository
  writeFileSync(repos, readFileSync(repos, "utf8").replace("path: ../../Week2/harness", `path: ${resolve(REPO, "../../Week2/harness")}`));
  const owner = join(root, "registry/owners/owner-dev.yaml");
  const model = new CostModel(0.1);
  const { db, ex } = setup(model, registrySource(root));
  spent(db, 3.0);
  followup(ex, "f1");
  await ex.runAll();
  assert.deepEqual(deferred(db), ["owner"]);
  writeFileSync(owner, readFileSync(owner, "utf8").replace("model_cost_per_day_usd: 3", "model_cost_per_day_usd: 5"));
  await ex.runAll();
  assert.deepEqual(model.calls, ["outreach"]);
  assert.deepEqual(deferred(db), []);
});

test("an owner approval still goes through at the cap: it calls no model", async () => {
  const model = new CostModel(0.1, a => a.id === "outreach"
    ? [{ tool: "send_message", reason: "first note", args: { person_id: "ana", to: "ana@sandbox.test", subject: "Hello", body: "A short note.", step: "first" } }] : []);
  const { db, ex } = setup(model);
  followup(ex, "f1");
  await ex.runAll();
  spent(db, 5.0);
  ex.ownerDecision(db.get<{ approval_id: string }>("SELECT approval_id FROM approvals")!.approval_id, "approved");
  await ex.runAll();
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM sandbox_mail WHERE direction='out'")!.n, 1);
  assert.deepEqual(deferred(db), []);
});

test("graded run 3: an earlier market run's spend on the same simulated day does not count against this one", () => {
  const db = new Db(join(mkdtempSync(join(tmpdir(), "spend-")), "state.db"));
  recordSpend(db, { run_id: "from-the-last-market-run", agent_id: "lead" }, { model: "test", input_tokens: 0, output_tokens: 0, cost_usd: 5 });
  assert.equal(spentToday(db), 0);
  assert.equal(spentToday(db, "lead"), 0);
  spent(db, 0.25);
  assert.equal(spentToday(db, "lead"), 0.25);
});
