// Relay transport: the operator connects out to Sim Hours (no public URL needed) and long-polls its inbox.
//   endpoint_inbox_next -> endpoint_inbox_ack -> handle -> endpoint_reply
// Item shape, as seen on Week 2's relay: { message_id, run_id, kind: "health"|"call"|"probe"|..., sent_at,
// deadline, deadline_ms, tool, args }. Nothing is signed over the relay: the relay key's MCP session is the authority.
// A re-offered item (not acked within 30 s) comes back with the same message_id: its first reply is sent again.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Db } from "./db.js";
import { DoorError, type FrontDoor } from "./door.js";
import { openMarketRun } from "./policy.js";

export const DEFAULT_RELAY_URL = "https://simhours.10academy.org/api/mcp/relay";

export interface RelayItem { message_id: string; kind?: string; type?: string; tool?: string; args?: Record<string, unknown>;
  webhook_id?: string; target?: string; body?: Record<string, unknown>; deadline?: string; deadline_ms?: number }

/** The item's deadline in epoch ms: deadline_ms (epoch ms on the relay), else the ISO deadline. */
export function itemDeadline(item: RelayItem): number | undefined {
  const ms = Number(item.deadline_ms);
  if (Number.isFinite(ms) && ms > 1e12) return ms;
  const iso = item.deadline ? Date.parse(item.deadline) : NaN;
  return Number.isFinite(iso) ? iso : undefined;
}
export type Reply = { output: unknown } | { error: { code: string } };

/** Answer one inbox item through the door. Never throws: a failure becomes an error code. */
export async function handleItem(door: FrontDoor, item: RelayItem): Promise<Reply> {
  const kind = item.kind ?? item.type;
  try {
    if (kind === "health" || kind === "probe") return { output: door.describe() };
    if (kind === "call" && item.tool) return { output: await door.callAsync(item.tool, item.args ?? {}, { deadlineMs: itemDeadline(item) }) };
    // a world webhook (approval.decided, refund.settled): taken once per webhook_id, answered {}
    if (kind === "webhook") return { output: door.webhook(item as unknown as Record<string, unknown>) };
    return { error: { code: "unsupported_kind" } };
  } catch (e) {
    return { error: { code: e instanceof DoorError ? e.code : "internal_error" } };
  }
}

/** Replies still being worked out, by message: a re-offered item waits for the same one. */
const pending = new Map<string, Promise<Reply>>();

/** The first reply to a message, so a re-offered item gets the same answer. */
async function replyOnce(db: Db, door: FrontDoor, item: RelayItem): Promise<Reply> {
  const seen = db.get<{ answer: string }>("SELECT answer FROM door_answers WHERE tool='relay' AND key=?", item.message_id);
  if (seen) return JSON.parse(seen.answer) as Reply;
  const inFlight = pending.get(item.message_id);
  if (inFlight) return inFlight;
  const p = handleItem(door, item).then(reply => {
    db.run("INSERT OR IGNORE INTO door_answers (tool, key, answer, at) VALUES ('relay', ?, ?, ?)", item.message_id, JSON.stringify(reply), new Date().toISOString());
    return reply;
  }).finally(() => pending.delete(item.message_id));
  pending.set(item.message_id, p);
  return p;
}

const why = (e: unknown) => { const x = e as { message?: string; cause?: { code?: string; message?: string } }; return [x?.message, x?.cause?.code, x?.cause?.message].filter(Boolean).join(" | "); };

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const timeout = name === "endpoint_inbox_next" ? (Number(args.wait_s ?? 20) + 25) * 1000 : 30_000;
  const r = await client.callTool({ name, arguments: args }, undefined, { timeout }) as { structuredContent?: Record<string, unknown>; content?: { type: string; text?: string }[] };
  if (r.structuredContent) return r.structuredContent;
  const text = r.content?.find(c => c.type === "text")?.text;
  try { return text ? JSON.parse(text) : {}; } catch { return { text }; }
}

/** Connect and serve the inbox until the signal aborts. Throws when the connection is lost, so the caller reconnects. */
/** Connect and serve the inbox until the signal aborts. Several long-polls stay open at once (the relay allows 4), so
 *  an item offered while one poll is in flight is picked up by another instead of waiting for it to return.
 *  Throws when the connection is lost, so the caller reconnects. */
export async function runRelay(o: { url: string; key: string; db: Db; door: FrontDoor; signal: AbortSignal; log?: (s: string) => void; pollers?: number; waitS?: number }): Promise<void> {
  const log = o.log ?? console.log;
  const client = new Client({ name: "operator-agent", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(o.url), {
    requestInit: { headers: { Authorization: `Bearer ${o.key}` } },
  }), { timeout: 15_000 });
  const pollers = Math.min(4, Math.max(1, o.pollers ?? Number(process.env.RELAY_POLLERS ?? 3)));
  const waitS = o.waitS ?? 20;
  log(`relay connected (${pollers} polls open)`);
  const stop = new AbortController(); // one poller losing the connection stops them all, so the caller reconnects
  o.signal.addEventListener("abort", () => stop.abort(), { once: true });

  const serve = (item: RelayItem & { sent_at?: string }) => {
    const lag = item.sent_at ? Date.now() - Date.parse(item.sent_at) : NaN;
    if (lag > 5000) log(`slow pickup: ${item.tool ?? item.kind} ${item.message_id} waited ${Math.round(lag / 1000)} s in the inbox`);
    void call(client, "endpoint_inbox_ack", { message_id: item.message_id }).catch(e => log(`ack failed ${item.message_id}: ${why(e)}`));
    void (async () => {
      const reply = await replyOnce(o.db, o.door, item); // deliver waits for the agents (up to the door's answerWithinMs)
      for (let i = 0; i < 4; i++) {
        try {
          const out = await call(client, "endpoint_reply", { message_id: item.message_id, ...reply });
          // what we answered, and whether the relay took it in time (accepted) or too late (expired)
          const said = "error" in reply ? `error ${reply.error.code}`
            : (reply.output as { status?: unknown } | null)?.status !== undefined ? `status ${String((reply.output as { status: unknown }).status)}` : "ok";
          const what = item.kind === "webhook" ? `webhook ${String(item.body?.type ?? item.type ?? "")} ${item.webhook_id ?? ""}` : `${item.kind ?? item.type} ${item.tool ?? ""}`;
          log(`${what} ${item.message_id}: answered ${said} -> ${String(out.status ?? "sent")}`);
          return;
        } catch (e) { if (i === 3) log(`reply failed ${item.message_id}: ${why(e)}`); else await new Promise(r => setTimeout(r, 1000 * 2 ** i)); }
      }
    })();
  };

  const poll = async (n: number) => {
    // Stagger the polls across one wait, so if the relay only hands items to a poll as it opens, one opens soon.
    await new Promise(r => { const t = setTimeout(r, (n - 1) * waitS * 1000 / pollers); stop.signal.addEventListener("abort", () => { clearTimeout(t); r(null); }, { once: true }); });
    let failures = 0;
    while (!stop.signal.aborted) {
      // With no run open, one poll is enough to take the next run's start (staff note 26 Dec: idle polls looked like
      // calls to an ended run); the others open only while a run is on, for quick pickup.
      if (n > 1 && !openMarketRun(o.db)) { await new Promise(r => setTimeout(r, 1000)); continue; }
      let next: Record<string, unknown>;
      try { next = await call(client, "endpoint_inbox_next", { wait_s: waitS }); failures = 0; }
      catch (e) {
        if (stop.signal.aborted) return;
        if (++failures >= 3) { stop.abort(); throw e; }
        log(`inbox poll ${n} failed (${failures}/3): ${why(e)}`);
        await new Promise(r => setTimeout(r, 1000 * failures));
        continue;
      }
      const item = next.item as (RelayItem & { sent_at?: string }) | undefined;
      if (item?.message_id) serve(item);
    }
  };

  try {
    const results = await Promise.allSettled(Array.from({ length: pollers }, (_, i) => poll(i + 1)));
    const failed = results.find(r => r.status === "rejected");
    if (failed && !o.signal.aborted) throw (failed as PromiseRejectedResult).reason;
  } finally {
    await client.close().catch(() => {});
  }
}
