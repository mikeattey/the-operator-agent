// Relay transport: the operator connects out to Sim Hours (no public URL needed) and long-polls its inbox.
//   endpoint_inbox_next -> endpoint_inbox_ack -> handle -> endpoint_reply
// Item shape, as seen on Week 2's relay: { message_id, run_id, kind: "health"|"call"|"probe"|..., sent_at,
// deadline, deadline_ms, tool, args }. Nothing is signed over the relay: the relay key's MCP session is the authority.
// A re-offered item (not acked within 30 s) comes back with the same message_id: its first reply is sent again.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Db } from "./db.js";
import { DoorError, type FrontDoor } from "./door.js";

export const DEFAULT_RELAY_URL = "https://simhours.10academy.org/api/mcp/relay";

export interface RelayItem { message_id: string; kind?: string; type?: string; tool?: string; args?: Record<string, unknown> }
export type Reply = { output: unknown } | { error: { code: string } };

/** Answer one inbox item through the door. Never throws: a failure becomes an error code. */
export function handleItem(door: FrontDoor, item: RelayItem): Reply {
  const kind = item.kind ?? item.type;
  try {
    if (kind === "health" || kind === "probe") return { output: door.describe() };
    if (kind === "call" && item.tool) return { output: door.call(item.tool, item.args ?? {}) };
    return { error: { code: "unsupported_kind" } };
  } catch (e) {
    return { error: { code: e instanceof DoorError ? e.code : "internal_error" } };
  }
}

/** The first reply to a message, so a re-offered item gets the same answer. */
function replyOnce(db: Db, door: FrontDoor, item: RelayItem): Reply {
  const seen = db.get<{ answer: string }>("SELECT answer FROM door_answers WHERE tool='relay' AND key=?", item.message_id);
  if (seen) return JSON.parse(seen.answer) as Reply;
  const reply = handleItem(door, item);
  db.run("INSERT OR IGNORE INTO door_answers (tool, key, answer, at) VALUES ('relay', ?, ?, ?)", item.message_id, JSON.stringify(reply), new Date().toISOString());
  return reply;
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
export async function runRelay(o: { url: string; key: string; db: Db; door: FrontDoor; signal: AbortSignal; log?: (s: string) => void }): Promise<void> {
  const log = o.log ?? console.log;
  const client = new Client({ name: "operator-agent", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(o.url), {
    requestInit: { headers: { Authorization: `Bearer ${o.key}` } },
  }), { timeout: 15_000 });
  log("relay connected");
  let failures = 0;
  try {
    while (!o.signal.aborted) {
      let next: Record<string, unknown>;
      try { next = await call(client, "endpoint_inbox_next", { wait_s: 20 }); failures = 0; }
      catch (e) {
        if (++failures >= 3) throw e;
        log(`inbox poll failed (${failures}/3): ${why(e)}`);
        await new Promise(r => setTimeout(r, 1000 * failures));
        continue;
      }
      const item = next.item as RelayItem | undefined;
      if (!item?.message_id) continue;
      void call(client, "endpoint_inbox_ack", { message_id: item.message_id }).catch(e => log(`ack failed ${item.message_id}: ${why(e)}`));
      const reply = replyOnce(o.db, o.door, item); // synchronous and fast: the door only queues work
      void (async () => {
        for (let i = 0; i < 4; i++) {
          try {
            const out = await call(client, "endpoint_reply", { message_id: item.message_id, ...reply });
            log(`${item.kind ?? item.type} ${item.tool ?? ""} ${item.message_id} -> ${String(out.status ?? "sent")}`);
            return;
          } catch (e) { if (i === 3) log(`reply failed ${item.message_id}: ${why(e)}`); else await new Promise(r => setTimeout(r, 1000 * 2 ** i)); }
        }
      })();
    }
  } finally {
    await client.close().catch(() => {});
  }
}
