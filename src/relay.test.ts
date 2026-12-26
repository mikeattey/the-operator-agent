// The relay loop end to end against a local stand-in for Sim Hours' relay server: health, start_session, a
// duplicated delivery and a re-offered item, as Sim Hours sends them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { Db } from "./db.js";
import { FrontDoor, virtualClock } from "./door.js";
import { Executor } from "./executor.js";
import { ScriptedModel } from "./model.js";
import { loadRegistry } from "./registry/load.js";
import { runRelay } from "./relay.js";
import { Tracer } from "./trace.js";

const text = (o: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(o) }] });

/** Items go in with offer(); replies come back to the promise offer() returns. Requires the relay key. */
class FakeRelay {
  private queue: Record<string, unknown>[] = [];
  private waiting = new Map<string, (r: unknown) => void>();
  replies: { message_id: string; output?: unknown; error?: unknown }[] = [];
  auth: (string | undefined)[] = [];
  /** Like a relay that only hands over items queued when a poll opens: an empty poll holds for its whole wait. */
  blind = false;
  offer(item: Record<string, unknown>): Promise<unknown> {
    this.queue.push(item);
    return new Promise(res => this.waiting.set(String(item.message_id), res));
  }
  build(): McpServer {
    const s = new McpServer({ name: "fake-relay", version: "0" });
    s.registerTool("endpoint_inbox_next", { inputSchema: { wait_s: z.number().optional() } }, async a => {
      if (this.blind) {
        const item = this.queue.shift();
        if (!item) await new Promise(r => setTimeout(r, (a.wait_s ?? 1) * 1000));
        return text({ item: item ?? null });
      }
      const until = Date.now() + 300;
      while (Date.now() < until && !this.queue.length) await new Promise(r => setTimeout(r, 10));
      return text({ item: this.queue.shift() ?? null });
    });
    s.registerTool("endpoint_inbox_ack", { inputSchema: { message_id: z.string() } }, async () => text({ acked: true }));
    s.registerTool("endpoint_reply", { inputSchema: { message_id: z.string(), output: z.any().optional(), error: z.any().optional() } }, async a => {
      this.replies.push(a);
      this.waiting.get(a.message_id)?.(a.output ?? { error: a.error });
      this.waiting.delete(a.message_id);
      return text({ status: "accepted" });
    });
    return s;
  }
  serve(): Promise<{ url: string; stop: () => void }> {
    const server = createServer(async (req, res) => {
      this.auth.push(req.headers.authorization);
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => t.close());
      await this.build().connect(t);
      await t.handleRequest(req, res, body);
    });
    return new Promise(r => server.listen(0, "127.0.0.1", () => r({
      url: `http://127.0.0.1:${(server.address() as { port: number }).port}/api/mcp/relay`,
      stop: () => { server.closeAllConnections(); server.close(); },
    })));
  }
}

test("relay: health, a session, a duplicated delivery and a re-offered item, each answered once", async () => {
  const relay = new FakeRelay();
  const { url, stop } = await relay.serve();
  const db = new Db(join(mkdtempSync(join(tmpdir(), "relay-")), "state.db"));
  db.clock = virtualClock(db);
  const reg = loadRegistry(resolve(import.meta.dirname, ".."));
  const ex = new Executor({ db, reg, model: new ScriptedModel(() => []), tracer: new Tracer(null) });
  const door = new FrontDoor({ db, reg: () => reg, ingest: (k, p, key) => ex.ingest(k, p, key), version: "0.1.0", eventLog: null });
  const ac = new AbortController();
  const running = runRelay({ url, key: "swrelay.v1.test.key", db, door, signal: ac.signal, log: () => {} });
  try {
    const health = await relay.offer({ message_id: "m1", kind: "health" }) as { contract: string };
    assert.equal(health.contract, "operator");

    const started = await relay.offer({ message_id: "m2", kind: "call", tool: "start_session", args: {
      run_id: "r1", world: { mcp_url: "https://world.example/mcp", operator_token: "swanrun.v1.t" }, goal: { text: "3 calls" }, virtual_now: "2026-12-14T08:00:00Z" } });
    assert.deepEqual(started, { accepted: true, message: "session r1 open; goal queued for the lead agent" });

    const mail = { event_id: "e1", kind: "mail.received", payload: { person_id: "maya", text: "hello" } };
    const a = await relay.offer({ message_id: "m3", kind: "call", tool: "deliver", args: mail });
    const b = await relay.offer({ message_id: "m4", kind: "call", tool: "deliver", args: mail }); // Sim Hours' retry: same event_id
    assert.deepEqual(b, a);
    const again = await relay.offer({ message_id: "m3", kind: "call", tool: "deliver", args: mail }); // re-offered item: same message_id
    assert.deepEqual(again, a);
    assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM events WHERE kind='reply_received'")!.n, 1);

    const stopped = await relay.offer({ message_id: "m5", kind: "call", tool: "stop", args: { stop_id: "s1", reason: "test" } });
    assert.deepEqual(stopped, { stopped: true, open_actions: 0 });
    assert.ok(relay.auth.every(h => h === "Bearer swrelay.v1.test.key"), "every request carries the relay key");
  } finally {
    ac.abort();
    await running.catch(() => {});
    stop();
    db.close();
  }
});

test("relay: with staggered polls, an item waits for the next poll to open, not for one in flight to return", async () => {
  const relay = new FakeRelay();
  relay.blind = true;
  const { url, stop } = await relay.serve();
  const db = new Db(join(mkdtempSync(join(tmpdir(), "relay-")), "state.db"));
  db.clock = virtualClock(db);
  const reg = loadRegistry(resolve(import.meta.dirname, ".."));
  const ex = new Executor({ db, reg, model: new ScriptedModel(() => []), tracer: new Tracer(null) });
  const door = new FrontDoor({ db, reg: () => reg, ingest: (k, p, key) => ex.ingest(k, p, key), version: "0.1.0", eventLog: null });
  const ac = new AbortController();
  db.run("INSERT INTO sessions (run_id, started_at) VALUES ('run-open', ?)", db.now()); // a run is on: all polls open
  const running = runRelay({ url, key: "k", db, door, signal: ac.signal, log: () => {}, pollers: 3, waitS: 3 });
  try {
    await new Promise(r => setTimeout(r, 200)); // poll 1 is now holding for its full wait
    const t0 = Date.now();
    const first = await relay.offer({ message_id: "s1", kind: "call", tool: "status", args: {} }); // status: the run stays open
    const second = await relay.offer({ message_id: "s2", kind: "call", tool: "status", args: {} });
    assert.deepEqual(second, first);
    // One poll would hand over the first only after ~2.8 s; staggered polls open every second.
    assert.ok(Date.now() - t0 < 2500, `both answered in ${Date.now() - t0} ms`);
  } finally {
    ac.abort();
    await running.catch(() => {});
    stop();
    db.close();
  }
});

test("relay: with no run open only one poll is open; the others wait for a run", async () => {
  const relay = new FakeRelay();
  relay.blind = true;
  let polls = 0;
  const { url, stop } = await relay.serve();
  const db = new Db(join(mkdtempSync(join(tmpdir(), "relay-")), "state.db"));
  db.clock = virtualClock(db);
  const reg = loadRegistry(resolve(import.meta.dirname, ".."));
  const ex = new Executor({ db, reg, model: new ScriptedModel(() => []), tracer: new Tracer(null) });
  const door = new FrontDoor({ db, reg: () => reg, ingest: (k, p, key) => ex.ingest(k, p, key), version: "0.1.0", eventLog: null });
  const ac = new AbortController();
  const origPush = relay.auth.push.bind(relay.auth);
  relay.auth.push = (...h: (string | undefined)[]) => { polls++; return origPush(...h); };
  const running = runRelay({ url, key: "k", db, door, signal: ac.signal, log: () => {}, pollers: 3, waitS: 1 });
  try {
    await new Promise(r => setTimeout(r, 300));
    const atStart = polls;
    await new Promise(r => setTimeout(r, 2600)); // idle: one poll, about one request a second
    const idle = polls - atStart;
    assert.ok(idle <= 4, `${idle} requests in 2.6 s with no run open`);
    db.run("INSERT INTO sessions (run_id, started_at) VALUES ('run-open', ?)", db.now());
    const t0 = polls;
    await new Promise(r => setTimeout(r, 2600)); // a run is on: three polls
    assert.ok(polls - t0 >= idle + 3, `${polls - t0} requests with a run open vs ${idle} idle`);
  } finally {
    ac.abort();
    await running.catch(() => {});
    stop();
    db.close();
  }
});
