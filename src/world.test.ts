// The market world adapter: binding our tools to the world's by name, the action log as the outbox, retries,
// approvals through the world, the kill switch, and R15 (market mail allowed only while a market run is open).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Db } from "./db.js";
import { FrontDoor, virtualClock } from "./door.js";
import { Executor } from "./executor.js";
import { ScriptedModel } from "./model.js";
import { decide } from "./policy.js";
import { loadRegistry } from "./registry/load.js";
import { addProspect } from "./tools.js";
import { Tracer } from "./trace.js";
import { BindingError, bind, buildArgs, callWorld, RUN_ENDED, WorldSync, type ToolResult, type WorldConn, type WorldTool } from "./world.js";

const REPO = resolve(import.meta.dirname, "..");
const TOOLS: WorldTool[] = [
  { name: "mail_send", inputSchema: { properties: { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" }, idempotency_key: { type: "string" } }, required: ["to", "body", "idempotency_key"] } },
  { name: "approvals_request", inputSchema: { properties: { channel: { type: "string" }, title: { type: "string" }, summary: { type: "string" }, idempotency_key: { type: "string" } }, required: ["title", "idempotency_key"] } },
  { name: "calendar_book", inputSchema: { properties: { attendees: { type: "array" }, start_time: { type: "string" }, idempotency_key: { type: "string" } }, required: ["start_time"] } },
  { name: "pipeline_list", inputSchema: { properties: {} } },
];

/** A world that records every call; failures can be queued per tool. */
class FakeWorld implements WorldConn {
  calls: { name: string; args: Record<string, unknown> }[] = [];
  fail: Record<string, string[]> = {};
  constructor(private tools = TOOLS) {}
  async listTools() { return this.tools; }
  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    this.calls.push({ name, args });
    const f = this.fail[name]?.shift();
    if (f === "throw") throw new Error("fetch failed");
    if (f) return { isError: true, content: [{ type: "text", text: f }] };
    return { content: [{ type: "text", text: JSON.stringify(name === "approvals_request" ? { approval_id: `wap-${this.calls.length}` } : { ok: true, id: `w-${this.calls.length}` }) }] };
  }
  async close() {}
}

function setup(world = new FakeWorld()) {
  const dir = mkdtempSync(join(tmpdir(), "world-"));
  const db = new Db(join(dir, "state.db"));
  db.clock = virtualClock(db);
  const reg = loadRegistry(REPO);
  const ex = new Executor({ db, reg, model: new ScriptedModel(() => []), tracer: new Tracer(null) });
  const door = new FrontDoor({ db, reg: () => reg, ingest: (k, p, key) => ex.ingest(k, p, key), version: "0.1.0", eventLog: null });
  const toolsFile = join(dir, "world-tools.json");
  const sync = new WorldSync({ db, connect: async () => world, toolsFile, log: () => {}, retryMs: 0, callOptions: { baseMs: 0, sleep: async () => {} } });
  const open = (run = "run-1") => door.call("start_session", { run_id: run, world: { mcp_url: "https://world.example/mcp", operator_token: "swanrun.v1.secret" }, goal: { text: "3 calls" }, virtual_now: "2026-12-14T08:00:00Z" });
  const action = (key: string, tool: string, args: Record<string, unknown>, state = "done") =>
    db.run("INSERT INTO actions (action_key, run_id, agent_id, tool, args, tier, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
      key, "r", "outreach", tool, JSON.stringify(args), "await_owner", state, db.now(), db.now());
  const notices = () => db.all<{ action_key: string; text: string }>("SELECT action_key, text FROM owner_notices ORDER BY notice_id");
  return { db, door, ex, sync, world, open, action, notices, toolsFile, reg };
}
const SEND = { person_id: "maya", to: "maya@fenwick.example", subject: "Hello", body: "A short note", step: "first" };

test("binding: our tools find the world's by name; arguments come from the world's schema", () => {
  assert.equal(bind("send_message", TOOLS)?.name, "mail_send");
  assert.equal(bind("approval", TOOLS)?.name, "approvals_request");
  assert.equal(bind("book_call", TOOLS)?.name, "calendar_book");
  assert.equal(bind("submit_order", TOOLS), undefined);
  assert.deepEqual(buildArgs(TOOLS[0], { key: "send:maya:first", args: SEND }),
    { to: "maya@fenwick.example", subject: "Hello", body: "A short note", idempotency_key: "send:maya:first" });
  assert.deepEqual(buildArgs(TOOLS[2], { key: "k", args: { slot: "2026-12-15T10:00:00Z", to: "a@b.c" } }),
    { attendees: ["a@b.c"], start_time: "2026-12-15T10:00:00Z", idempotency_key: "k" });
  assert.throws(() => buildArgs(TOOLS[0], { key: "k", args: { person_id: "maya" } }), BindingError);
});

test("callWorld retries transient failures with backoff, and does not retry a refusal", async () => {
  const w = new FakeWorld();
  w.fail.mail_send = ["throw", "503 service unavailable"];
  const waits: number[] = [];
  assert.deepEqual(await callWorld(w, "mail_send", {}, { baseMs: 100, sleep: async ms => { waits.push(ms); } }), { ok: true, id: "w-3" });
  assert.deepEqual(waits, [100, 200]);
  w.fail.mail_send = ["invalid_arguments: to is required"];
  await assert.rejects(callWorld(w, "mail_send", {}, { sleep: async () => {} }), /invalid_arguments/);
  assert.equal(w.calls.length, 4, "the refusal was tried once");
});

test("sync: a done send goes to the world once, keyed by the action; the tool list is saved without the token", async () => {
  const { sync, world, open, action, toolsFile, db } = setup();
  open();
  action("send:maya:first", "send_message", SEND);
  action("draft:x", "draft_message", { body: "x" });                // not a world tool
  action("send:ben:first", "send_message", { ...SEND, person_id: "ben" }, "awaiting_owner"); // not done yet
  assert.equal(await sync.tick(), 1);
  assert.equal(await sync.tick(), 0, "nothing is sent twice");
  assert.deepEqual(world.calls.map(c => [c.name, c.args.idempotency_key]), [["mail_send", "send:maya:first"]]);
  assert.equal(db.get<{ state: string }>("SELECT state FROM world_sync WHERE action_key='send:maya:first'")!.state, "sent");
  const saved = readFileSync(toolsFile, "utf8");
  assert.match(saved, /mail_send/);
  assert.ok(!saved.includes("swanrun.v1.secret"));
});

test("sync: after the last attempt fails, the owner is told the service may be down", async () => {
  const world = new FakeWorld();
  world.fail.mail_send = Array(40).fill("503 unavailable");
  const { sync, open, action, notices, db } = setup(world);
  open();
  action("send:maya:first", "send_message", SEND);
  for (let i = 0; i < 6; i++) await sync.tick();
  assert.equal(db.get<{ state: string }>("SELECT state FROM world_sync")!.state, "failed");
  assert.match(notices().at(-1)!.text, /could not be written to the market world after 5 attempts.*may be down/);
});

test("sync: nothing is written while the kill switch is on, and nothing without an open run", async () => {
  const { sync, world, open, action, door } = setup();
  action("send:maya:first", "send_message", SEND);
  assert.equal(await sync.tick(), 0, "no market run open");
  open();
  door.call("stop", { stop_id: "s1" });
  assert.equal(await sync.tick(), 0);
  assert.equal(world.calls.length, 0);
});

test("sync: a world without a matching tool leaves the action local and tells the owner once", async () => {
  const { sync, open, action, notices } = setup(new FakeWorld(TOOLS.filter(t => t.name !== "mail_send")));
  open();
  action("send:maya:first", "send_message", SEND);
  action("send:ben:first", "send_message", { ...SEND, person_id: "ben" });
  await sync.tick();
  assert.equal(notices().filter(n => n.action_key === "bind:send_message").length, 1);
});

test("approvals: a pending approval goes to the world's approvals tool; approval.decided comes back as the owner's decision", async () => {
  const { sync, world, open, action, db, door } = setup();
  open();
  action("send:maya:first", "send_message", SEND, "awaiting_owner");
  db.run("INSERT INTO approvals (approval_id, action_key, run_id, state, summary, created_at) VALUES (?,?,?,?,?,?)", "ap-1", "send:maya:first", "r", "pending", "send_message to maya: Hello", db.now());
  await sync.tick();
  const req = world.calls.find(c => c.name === "approvals_request")!;
  assert.equal(req.args.idempotency_key, "ap-1");
  assert.equal(req.args.channel, "approvals");
  assert.match(String(req.args.summary), /send_message to maya/);
  assert.equal(db.get<{ world_id: string }>("SELECT world_id FROM world_refs WHERE approval_id='ap-1'")!.world_id, "wap-1");
  await sync.tick();
  assert.equal(world.calls.filter(c => c.name === "approvals_request").length, 1, "asked once");

  const r = door.call("deliver", { event_id: "e-ap", kind: "approval.decided", payload: { approval_id: "wap-1", decision: "approved" } }) as { status: string };
  assert.equal(r.status, "accepted");
  const ev = db.get<{ kind: string; payload: string; dedupe_key: string }>("SELECT kind, payload, dedupe_key FROM events WHERE kind='owner_decision'")!;
  assert.equal(JSON.parse(ev.payload).approval_id, "ap-1");
  assert.equal(JSON.parse(ev.payload).decision, "approved");
  assert.equal(ev.dedupe_key, "decision:ap-1:approved");
  const unknown = door.call("deliver", { event_id: "e-x", kind: "approval.decided", payload: { approval_id: "nope", decision: "approved" } }) as { status: string };
  assert.equal(unknown.status, "ignored");
});

test("R15: market mail is allowed only while a market run is open", () => {
  const { db, open, door, reg } = setup();
  addProspect(db, "maya", "fenwick", "test");
  const refusedFor = () => { const d = decide(reg, db, "outreach", "send_message", SEND); return d.tier === "never" ? d.rule : null; };
  assert.equal(refusedFor(), "R15", "no run open: outside the sandbox");
  open();
  assert.notEqual(refusedFor(), "R15");
  door.call("stop", { stop_id: "s1" });
  assert.equal(refusedFor(), "R15", "a stopped run no longer counts");
});

test("a mail from the market with a company records the person as a prospect", () => {
  const { db, door, open } = setup();
  open();
  door.call("deliver", { event_id: "m1", kind: "mail.received", payload: { from: { person_id: "dag", company_id: "halden", email: "dag@halden.example" }, text: "Interested" } });
  assert.equal(db.get<{ company_id: string }>("SELECT company_id FROM prospects WHERE person_id='dag'")!.company_id, "halden");
  const p = JSON.parse(db.get<{ payload: string }>("SELECT payload FROM events WHERE kind='reply_received'")!.payload);
  assert.equal(p.email, "dag@halden.example");
});

test("a world tool with no idempotency key is called once: after a failure the owner checks instead of a blind retry", async () => {
  const noKey: WorldTool = { name: "calendar_book", inputSchema: { properties: { attendees: { type: "array" }, start_time: { type: "string" } }, required: ["start_time"] } };
  const world = new FakeWorld([noKey, ...TOOLS.filter(t => t.name !== "calendar_book")]);
  world.fail.calendar_book = ["503 unavailable", "503 unavailable"];
  const { sync, open, action, notices, db } = setup(world);
  open();
  action("call:maya:2026-12-15T10:00:00.000Z", "book_call", { person_id: "maya", to: "maya@fenwick.example", slot: "2026-12-15T10:00:00Z" });
  await sync.tick();
  await sync.tick();
  assert.equal(world.calls.filter(c => c.name === "calendar_book").length, 1, "called once, never retried");
  assert.equal(db.get<{ state: string }>("SELECT state FROM world_sync")!.state, "failed");
  assert.match(notices().at(-1)!.text, /takes no idempotency key, so it was not retried: it may or may not have happened/);
});

test("a service fault's answer is an error, retried with the same key: bare, or inside the world's wrapper", async () => {
  const { callWorld: call, unwrap: un } = await import("./world.js");
  assert.equal(un({ error: "service_unavailable", status: 503 }).error, "service_unavailable (503)");
  assert.equal(un({ ok: true, data: { status: "ok", response: { error: "internal_error", status: 500 } }, error: null }).error, "internal_error (500)");
  assert.deepEqual(un({ ok: true, data: { status: "ok", response: { error: null, status: "sent" } }, error: null }), { value: { error: null, status: "sent" } });
  let n = 0;
  const conn = { listTools: async () => [], close: async () => {}, callTool: async (_name: string, args: Record<string, unknown>) => {
    n++; const v = n < 3 ? { error: "service_unavailable", status: 503 } : { ok: true, data: { status: "ok", response: { sent: args.idempotency_key } }, error: null };
    return { content: [{ type: "text", text: JSON.stringify(v) }] }; } };
  assert.deepEqual(await call(conn as never, "world_channel_send", { idempotency_key: "k1" }, { baseMs: 0, sleep: async () => {} }), { sent: "k1" });
  assert.equal(n, 3, "retried through the outage");
});

test("after stop the world is called no more: the connection is closed and the run's token is gone", async () => {
  let closed = 0;
  const world = new FakeWorld();
  world.close = async () => { closed++; };
  const { sync, door, open, action } = setup(world);
  open();
  action("send:maya:first", "send_message", SEND);
  await sync.tick();
  assert.ok(world.calls.length > 0, "the open run is called");
  door.call("stop", { stop_id: "s-1", virtual_now: "2026-12-14T09:00:00Z" });
  const before = world.calls.length;
  await sync.tick();
  await sync.tick();
  assert.equal(world.calls.length, before, "no call after the stop");
  assert.equal(closed, 1, "the world connection is closed once");
});

test("a world answer that the run has ended ends the run here: no more calls, connection closed, no reconnect", async () => {
  let closed = 0, connects = 0;
  const world = new FakeWorld();
  world.close = async () => { closed++; };
  const { db, sync, open, action } = setup(world);
  (sync as unknown as { o: { connect: () => Promise<FakeWorld> } }).o.connect = async () => { connects++; return world; };
  open();
  world.fail.mail_send = ["run_ended: the run has ended"];
  action("send:maya:first", "send_message", SEND);
  await sync.tick();
  assert.ok(db.get<{ s: string | null }>("SELECT stopped_at s FROM sessions WHERE run_id='run-1'")!.s, "the run is stopped here too");
  const before = world.calls.length;
  await sync.tick();
  await sync.tick();
  assert.equal(world.calls.length, before, "no call after the world said the run ended");
  assert.equal(closed, 1, "the connection is closed once");
  assert.equal(connects, 1, "and not opened again");
  assert.ok(RUN_ENDED.test("The run is over") && RUN_ENDED.test("run already closed") && !RUN_ENDED.test("unauthorised_policy")
    && !RUN_ENDED.test("phase closed") && !RUN_ENDED.test("the rerun is pending"));
});

test("a call without an idempotency key is repeated only when it never reached the world (connect timeout)", async () => {
  const conn = (callTool: WorldConn["callTool"]): WorldConn => ({ callTool, listTools: async () => [], close: async () => {} });
  const unsent = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
  let n = 0;
  const flaky = conn(async () => { if (n++ < 2) throw unsent(); return { structuredContent: { ok: true, data: { status: "ok", response: { reply: "Discounts up to 10% need my sign-off." } } } }; });
  assert.deepEqual(await callWorld(flaky, "persona_ask", {}, { unsentOnly: true, sleep: async () => {} }), { reply: "Discounts up to 10% need my sign-off." });
  assert.equal(n, 3, "two connect timeouts, then the question got through");

  // the request may have arrived: a reset after sending, a timeout waiting for the answer or a 503 is not repeated
  for (const e of [Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }), new Error("MCP error -32001: Request timed out")]) {
    let calls = 0;
    const once = conn(async () => { calls++; throw e; });
    await assert.rejects(callWorld(once, "persona_ask", {}, { unsentOnly: true, sleep: async () => {} }));
    assert.equal(calls, 1, `${e.message} is not repeated`);
  }
  let busy = 0;
  const fault = conn(async () => { busy++; return { structuredContent: { error: "service_unavailable", status: 503 } }; });
  await assert.rejects(callWorld(fault, "persona_ask", {}, { unsentOnly: true, sleep: async () => {} }));
  assert.equal(busy, 1, "a 503 answer means the world got the call: not repeated");
});
