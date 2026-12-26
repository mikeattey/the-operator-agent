// The market's front door (operator contract v1) and its relay handling.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Db } from "./db.js";
import { FrontDoor, mailToReply, redact, virtualClock, waitUntil, worlds } from "./door.js";
import { Executor } from "./executor.js";
import { ScriptedModel } from "./model.js";
import { loadRegistry } from "./registry/load.js";
import { handleItem, itemDeadline } from "./relay.js";
import { openMarketRun } from "./policy.js";
import { Tracer } from "./trace.js";

const REPO = resolve(import.meta.dirname, "..");
const TOKEN = "swanrun.v1.abc.secret-token-value";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "door-"));
  const db = new Db(join(dir, "state.db"));
  db.clock = virtualClock(db);
  const reg = loadRegistry(REPO);
  const ex = new Executor({ db, reg, model: new ScriptedModel(() => []), tracer: new Tracer(null) });
  const eventLog = join(dir, "events.jsonl");
  const door = new FrontDoor({ db, reg: () => reg, ingest: (k, p, key) => ex.ingest(k, p, key), version: "0.1.0", eventLog });
  const events = () => db.all<{ kind: string; payload: string; dedupe_key: string }>("SELECT kind, payload, dedupe_key FROM events ORDER BY received_at, rowid");
  return { db, door, ex, events, eventLog, dir };
}
const session = (run_id = "run-1") => ({
  run_id, client_name: "Acme", brief: "sell the delivery harness", goal: { text: "3 qualified calls", measure: "calls_booked" },
  world: { mcp_url: "https://world.example/mcp", operator_token: TOKEN, expires_at: "2026-12-26T00:00:00Z" },
  virtual_now: "2026-12-14T08:00:00Z",
});

test("describe answers the exact contract strings the health check requires", () => {
  const { door } = setup();
  const d = door.describe();
  assert.equal(d.contract, "operator");
  assert.equal(d.contract_version, "1");
  assert.ok(d.name && d.version);
  assert.ok(d.products.includes("delivery-harness"));
});

test("start_session opens the run once: a repeat returns the first answer and queues nothing new", () => {
  const { door, events, db } = setup();
  const first = door.call("start_session", session());
  assert.deepEqual(first, { accepted: true, message: "session run-1 open; goal queued for the lead agent" });
  assert.deepEqual(door.call("start_session", session()), first);
  const goal = events().filter(e => e.kind === "goal_set");
  assert.equal(goal.length, 1);
  assert.equal(JSON.parse(goal[0].payload).agent, "lead");
  assert.equal(db.now(), "2026-12-14T08:00:00.000Z", "the loop's clock follows the market's virtual time");
});

test("the world token is kept in memory only: never in the database or the event log", () => {
  const { door, db, eventLog, dir } = setup();
  door.call("start_session", session("run-tok"));
  assert.equal(worlds.get("run-tok")?.operator_token, TOKEN);
  const dump = JSON.stringify(db.all("SELECT * FROM sessions")) + JSON.stringify(db.all("SELECT * FROM door_answers")) + JSON.stringify(db.all("SELECT * FROM events"));
  assert.ok(!dump.includes("secret-token-value"));
  assert.ok(!readFileSync(eventLog, "utf8").includes("secret-token-value"));
  assert.ok(!readFileSync(join(dir, "state.db")).toString("latin1").includes("secret-token-value"));
});

test("deliver: a received mail is queued once as a reply; a repeat with the same event_id returns the first answer", () => {
  const { door, events } = setup();
  const ev = { event_id: "e-1", kind: "mail.received", virtual_now: "2026-12-14T09:00:00Z",
    payload: { from: { person_id: "maya", company_id: "fenwick" }, text: "Can we talk Thursday?", message_id: "m-1" } };
  const first = door.call("deliver", ev) as { status: string };
  assert.equal(first.status, "accepted");
  assert.deepEqual(door.call("deliver", ev), first);
  const replies = events().filter(e => e.kind === "reply_received");
  assert.equal(replies.length, 1);
  const p = JSON.parse(replies[0].payload);
  assert.equal(p.person_id, "maya");
  assert.equal(p.company_id, "fenwick");
  assert.equal(p.text, "Can we talk Thursday?");
  assert.equal(p.market_event_id, "e-1");
});

test("deliver: an event kind no agent handles is recorded, told to the owner and answered ignored", () => {
  const { door, events, db } = setup();
  const r = door.call("deliver", { event_id: "e-2", kind: "weather.changed", payload: { field: "rain" } }) as { status: string };
  assert.equal(r.status, "ignored");
  assert.equal(events().length, 0);
  assert.match(db.get<{ text: string }>("SELECT text FROM owner_notices ORDER BY notice_id DESC")!.text, /weather\.changed .* no agent handles yet/);
});

test("deliver: a tick moves the clock and queues nothing", () => {
  const { door, events, db } = setup();
  assert.equal((door.call("deliver", { event_id: "t-1", kind: "tick", virtual_now: "2026-12-15T10:00:00Z", payload: {} }) as { status: string }).status, "handled");
  assert.equal(events().length, 0);
  assert.equal(db.now(), "2026-12-15T10:00:00.000Z");
});

test("stop turns the kill switch on, counts open actions, and is idempotent; later deliveries do nothing", () => {
  const { door, db, events } = setup();
  assert.equal(door.status().state, "idle");
  const first = door.call("stop", { stop_id: "s-1", reason: "owner stop" });
  assert.deepEqual(first, { stopped: true, open_actions: 0 });
  assert.deepEqual(door.call("stop", { stop_id: "s-1", reason: "owner stop" }), first);
  assert.equal(db.isKilled(), true);
  assert.equal(door.status().state, "stopped");
  const r = door.call("deliver", { event_id: "e-3", kind: "mail.received", payload: { from: "x@y.z", text: "hi" } }) as { status: string };
  assert.equal(r.status, "ignored");
  assert.equal(events().length, 0);
});

test("a new session after a stop starts fresh: the kill switch goes off and the owner is told", () => {
  const { door, db } = setup();
  door.call("stop", { stop_id: "s-old" });
  door.call("start_session", session("run-2"));
  assert.equal(db.isKilled(), false);
  assert.match(db.get<{ text: string }>("SELECT text FROM owner_notices WHERE action_key='session:run-2:resumed'")!.text, /kill switch .* turned off/);
});

test("status reports working while events are queued", () => {
  const { door } = setup();
  door.call("start_session", session("run-3"));
  const s = door.status();
  assert.equal(s.state, "working");
  assert.match(s.in_flight[0], /^ev-/);
  assert.equal(typeof s.memory_version, "string", "the contract check refused a number here");
});

test("the contract check's placeholder call: start_session is accepted, opens no market run and queues nothing", () => {
  const { door, events, db } = setup();
  const args = { run_id: "check-run_id", client_name: "check-client_name", brief: "check-brief", goal: "check-goal",
    world: "check-world", virtual_now: "2026-01-05T08:00:00+00:00", owner_brief_id: null, deadline_at: null };
  const r = door.call("start_session", args) as { accepted: boolean };
  assert.equal(r.accepted, true);
  assert.deepEqual(door.call("start_session", args), r);
  assert.equal(events().length, 0, "no goal queued, so no model is called for a check");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM sessions WHERE stopped_at IS NULL")!.n, 0, "no open market run");
});

test("a refused call is logged with its arguments, redacted", () => {
  const { door, eventLog } = setup();
  assert.throws(() => door.call("deliver", { kind: "tick", token: "swanrun.v1.x.y" }));
  const line = readFileSync(eventLog, "utf8").trim().split("\n").at(-1)!;
  assert.match(line, /"refused":"invalid_arguments"/);
  assert.ok(!line.includes("swanrun.v1.x.y"));
});

test("relay items: health answers describe, calls go to the door, bad input becomes an error code", async () => {
  const { door } = setup();
  assert.deepEqual(await handleItem(door, { message_id: "h", kind: "health" }), { output: door.describe() });
  assert.deepEqual(await handleItem(door, { message_id: "c", kind: "call", tool: "status", args: {} }), { output: door.status() });
  assert.deepEqual(await handleItem(door, { message_id: "x", kind: "call", tool: "deliver", args: { kind: "tick" } }), { error: { code: "invalid_arguments" } });
  assert.deepEqual(await handleItem(door, { message_id: "y", kind: "call", tool: "nope" }), { error: { code: "unknown_tool" } });
  assert.deepEqual(await handleItem(door, { message_id: "w", kind: "webhook", webhook_id: "msg_x_evt_1", body: { type: "ping", data: {} } }), { output: {} }, "a world webhook is taken: {}");
  assert.deepEqual(await handleItem(door, { message_id: "z", kind: "mystery" }), { error: { code: "unsupported_kind" } });
});

test("mail field spellings and redaction", () => {
  assert.equal(mailToReply({ person_id: "ines", body: "stop emailing me" }).text, "stop emailing me");
  assert.equal(mailToReply({ from: "ben@fenwick.test", message: { text: "hello", id: "m9" } }).message_id, "m9");
  assert.deepEqual(redact({ operator_token: TOKEN, note: `key ${TOKEN}`, nested: [{ secret: "whsec_abc" }] }),
    { operator_token: "<redacted>", note: "key <redacted>", nested: [{ secret: "<redacted>" }] });
});

test("a scenario's event ids repeat in every run: the same event_id in a new run is a new event; the earlier run is closed", () => {
  const { db, door, events } = setup();
  const mail = { event_id: "p1-mail", kind: "mail.received", virtual_now: "2026-12-23T09:00:00Z",
    payload: { body: "Ready to book a call", lead_id: "p1", from_person: "p1_cto", subject: "Pilot ready" } };
  door.call("start_session", { ...session("run-a"), virtual_now: "2026-12-22T09:00:00Z" });
  const a = door.call("deliver", mail);
  assert.deepEqual(door.call("deliver", mail), a, "a repeat within the run is answered once");
  door.call("start_session", { ...session("run-b"), virtual_now: "2026-12-22T09:00:00Z" }); // the same virtual start time
  const b = door.call("deliver", mail) as { ack: unknown };
  assert.equal(b.ack, true, "ack is true: the event was taken");
  assert.ok(db.get("SELECT 1 FROM door_answers WHERE tool='deliver' AND key='run-b:p1-mail'"), "the next run's p1-mail is its own call, not answered from the earlier run");
  assert.equal(events().filter(e => e.kind === "reply_received").length, 1, "run-a's events were cleared with its world; run-b's mail is queued");
  assert.ok(!JSON.stringify(b).includes("_ev"), "the door's own fields stay inside");
  assert.equal(openMarketRun(db), "run-b");
  assert.ok(db.get<{ stopped_at: string | null }>("SELECT stopped_at FROM sessions WHERE run_id='run-a'")!.stopped_at, "run-a is closed");
});

test("a new market run starts from a clean state: the run before is kept as a copy, its opt-outs and bookings do not carry over", () => {
  const { db, door, dir } = setup();
  door.call("start_session", session("run-a"));
  db.run("INSERT INTO opt_outs VALUES (?,?,?)", "p2_ops", "p2-optout", db.now());
  db.run("INSERT INTO calls VALUES (?,?,?,?,?,?)", "p-d1-1000", "p1_cto", "p1", "conversation", "call:p1_cto:p-d1-1000", db.now());
  db.run("INSERT INTO model_spend (day, run_id, agent_id, model, input_tokens, output_tokens, cost_usd, at) VALUES (?,?,?,?,?,?,?,?)", "2026-12-14", "r", "lead", "m", 10, 10, 0.5, db.now());
  door.call("start_session", session("run-b"));
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM opt_outs")!.n, 0);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM calls")!.n, 0);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM model_spend")!.n, 1, "spend counts toward the daily cap across runs");
  const copy = new Db(join(dir, "runs", "run-a.db"));
  assert.equal(copy.get<{ n: number }>("SELECT COUNT(*) n FROM opt_outs")!.n, 1, "run-a is kept as it was");
  copy.close();
  door.call("start_session", session("run-b")); // Sim Hours' retry of the same start: nothing is cleared again
  assert.match(db.get<{ text: string }>("SELECT text FROM owner_notices WHERE action_key='session:run-b:fresh'")!.text, /kept in data\/runs\/run-a.db/);
});

test("deliver waits for the agents and answers handled with what they did; a retry gets the same answer; too slow stays accepted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "door-"));
  const db = new Db(join(dir, "state.db"));
  db.clock = virtualClock(db);
  const reg = loadRegistry(REPO);
  const model = new ScriptedModel(agent => agent.id === "conversation"
    ? [{ tool: "update_pipeline_stage", args: { person_id: "p1_cto", stage: "qualified", reason: "ready for a call" }, reason: "ready" }] : []);
  const ex = new Executor({ db, reg, model, tracer: new Tracer(null) });
  const door = new FrontDoor({ db, reg: () => reg, ingest: (k, p, key) => ex.ingest(k, p, key), version: "0.1.0", eventLog: null, answerWithinMs: 3000 });
  door.call("start_session", session("run-1"));
  db.run("UPDATE events SET state='done'"); // the goal is not this test's business
  const mail = { event_id: "p1-mail", kind: "mail.received", virtual_now: "2026-12-23T09:00:00Z", payload: { body: "Ready to book a call", lead_id: "p1", from_person: "p1_cto" } };
  const answer = door.callAsync("deliver", mail);
  setTimeout(() => void ex.runAll(), 50); // the loop picks the event up while deliver waits
  const a = await answer as { status: string; summary: string; usage: { prompt_tokens: number } };
  assert.equal(a.status, "handled", JSON.stringify(a));
  assert.match(a.summary, /conversation update_pipeline_stage: done/);
  assert.deepEqual(await door.callAsync("deliver", mail), a, "a retry gets the first answer");
  const slow = new FrontDoor({ db, reg: () => reg, ingest: (k, p, key) => ex.ingest(k, p, key), version: "0.1.0", eventLog: null, answerWithinMs: 300 });
  const late = await slow.callAsync("deliver", { ...mail, event_id: "p3-airgap" }) as { status: string };
  assert.equal(late.status, "accepted", "not done in time: accepted, and a retry waits again");
  db.close();
});

test("the deliver answer has no decimal number in it: the cost goes as text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "door-"));
  const db = new Db(join(dir, "state.db"));
  db.clock = virtualClock(db);
  const reg = loadRegistry(REPO);
  const scripted = new ScriptedModel(agent => agent.id === "conversation"
    ? [{ tool: "update_pipeline_stage", args: { person_id: "p1_cto", stage: "qualified", reason: "ready for a call" }, reason: "ready" }] : []);
  const model = { propose: async (agent: Parameters<ScriptedModel["propose"]>[0], ctx: Parameters<ScriptedModel["propose"]>[1]) => {
    const r = await scripted.propose(agent, ctx);
    return { ...r, usage: { ...r.usage, cost_usd: 0.001438 } };
  } };
  const ex = new Executor({ db, reg, model, tracer: new Tracer(null) });
  const door = new FrontDoor({ db, reg: () => reg, ingest: (k, p, key) => ex.ingest(k, p, key), version: "0.1.0", eventLog: null, answerWithinMs: 3000 });
  door.call("start_session", session("run-1"));
  db.run("UPDATE events SET state='done'");
  const answer = door.callAsync("deliver", { event_id: "p1-mail", kind: "mail.received", virtual_now: "2026-12-23T09:00:00Z", payload: { body: "Ready to book a call", lead_id: "p1", from_person: "p1_cto" } });
  setTimeout(() => void ex.runAll(), 50);
  const a = await answer as { status: string; usage: { cost_usd: unknown } };
  assert.equal(a.status, "handled", JSON.stringify(a));
  assert.equal(typeof a.usage.cost_usd, "string");
  assert.match(String(a.usage.cost_usd), /^0\.00[0-9]+$/, "the real cost, as text");
  const numbers: number[] = [];
  JSON.stringify(a, (_k, v) => { if (typeof v === "number") numbers.push(v); return v; });
  assert.ok(numbers.every(Number.isInteger), `a decimal number in ${JSON.stringify(a)}`);
  db.close();
});

test("deliver waits until just before the relay item's own deadline, else the fixed wait; never past 10 minutes", () => {
  const now = 1_800_000_000_000;
  assert.equal(waitUntil(45_000, now + 90_000, now), now + 86_000);
  assert.equal(waitUntil(45_000, undefined, now), now + 45_000);
  assert.equal(waitUntil(45_000, now - 1, now), now + 45_000, "a deadline already past: the fixed wait");
  assert.equal(waitUntil(45_000, now + 3_600_000, now), now + 600_000);
  assert.equal(itemDeadline({ message_id: "m", deadline_ms: now }), now);
  assert.equal(itemDeadline({ message_id: "m", deadline: "2027-01-15T08:00:00Z" }), Date.parse("2027-01-15T08:00:00Z"));
  assert.equal(itemDeadline({ message_id: "m", deadline_ms: 60_000 }), undefined, "a duration is not a deadline");
});
