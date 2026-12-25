// The market world: the Sim Hours MCP door a market run gives us at start_session (world.mcp_url + operator_token).
// Its tool names and input schemas are only known at run time (tools/list), so our tools are bound to the world's by
// name patterns, and each argument by name, from the schema the world publishes. The tool list is saved (no token)
// to data/door/world-tools.json, so a binding that misses can be fixed after a practice run.
//
// The action log is the outbox. The loop performs every action locally, exactly once, as before. WorldSync then
// pushes each done action that touches the world to the matching world tool, once, with the action key as the
// world's idempotency_key, so a retry after a crash or a timeout is the same call. Approvals that wait for the owner
// go to the world's approvals tool; its approval.decided event comes back through the door as the owner's decision.
// Failures are retried with exponential backoff; after the last attempt the owner is told. Nothing is written to the
// world while the kill switch is on.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Db } from "./db.js";
export interface World { mcp_url: string; operator_token: string; expires_at?: string }
/** run_id -> world door. In memory only: a token must never reach the disk. */
export const worlds = new Map<string, World>();
import { openMarketRun } from "./policy.js";

export interface WorldTool {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, { type?: string | string[]; description?: string }>; required?: string[] };
}
export interface ToolResult { isError?: boolean; structuredContent?: unknown; content?: { type: string; text?: string }[] }
export interface WorldConn {
  listTools(): Promise<WorldTool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
}

/** Connect to the world's MCP door with the run's operator token. */
export async function connectWorld(w: World): Promise<WorldConn> {
  const client = new Client({ name: "operator-agent", version: "0.1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(w.mcp_url), {
    requestInit: { headers: { Authorization: `Bearer ${w.operator_token}` } },
  }), { timeout: 15_000 });
  return {
    async listTools() {
      const tools: WorldTool[] = [];
      let cursor: string | undefined;
      do { const r = await client.listTools(cursor ? { cursor } : undefined); tools.push(...(r.tools as WorldTool[])); cursor = r.nextCursor; } while (cursor);
      return tools;
    },
    callTool: (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 30_000 }) as Promise<ToolResult>,
    close: () => client.close(),
  };
}

// ------------------------------------------------------------------ binding

/** Our tools whose effect belongs in the market world, and the world tool names that do the same job. The first
 *  pattern that matches a listed tool wins. "approval" is the owner-approval request, not one of our tools. */
export const BINDINGS: Record<string, RegExp[]> = {
  send_message: [/^(mail|email)[_.-]?send$/i, /send[_.-]?(mail|email|message)/i, /(mail|email)[_.-]?(send|compose|reply)/i],
  quote_price: [/^(mail|email)[_.-]?send$/i, /send[_.-]?(mail|email|message)/i, /(mail|email)[_.-]?(send|compose|reply)/i],
  notify_customer: [/^(mail|email)[_.-]?send$/i, /send[_.-]?(mail|email|message)/i, /(mail|email)[_.-]?(send|compose|reply)/i],
  book_call: [/^calendar[_.-]?(book|create|schedule)/i, /(book|schedule)[_.-]?(call|meeting|event)/i, /calendar.*(book|create|add)/i],
  update_pipeline_stage: [/^pipeline[_.-]?(update|set|move)/i, /pipeline.*stage/i, /(lead|deal|opportunity)[_.-]?(update|stage)/i],
  add_prospect: [/^pipeline[_.-]?(add|create)/i, /(lead|prospect|contact|deal)[_.-]?(add|create)/i],
  submit_order: [/^delivery[_.-]?(submit|order|create)/i, /(submit|create|place)[_.-]?order/i],
  approval: [/^approvals?[_.-]?request/i, /request[_.-]?approval/i, /approval.*(create|ask)/i],
};
export const WORLD_TOOLS = Object.keys(BINDINGS).filter(t => t !== "approval");

export function bind(ours: string, tools: WorldTool[]): WorldTool | undefined {
  for (const re of BINDINGS[ours] ?? []) { const t = tools.find(x => re.test(x.name)); if (t) return t; }
  return undefined;
}

export interface Source { key: string; args: Record<string, unknown>; title?: string; text?: string; email?: string; company?: string }

/** Where each world argument comes from, by its name. Our own argument of the same name wins. */
const KEY_FIELD = /^(idempotency[_-]?key|client[_-]?ref|request[_-]?key|dedupe[_-]?key|external[_-]?id)$/i;
/** Does the world tool take an idempotency key? Without one, a retry after a failure could do the thing twice. */
export const takesKey = (t: WorldTool) => Object.keys(t.inputSchema?.properties ?? {}).some(n => KEY_FIELD.test(n));

const FROM: [RegExp, (s: Source) => unknown][] = [
  [KEY_FIELD, s => s.key],
  [/^(to|recipients?|to[_-]?(email|address)|email|address|attendees?|participants?|invitees?|guests?)$/i, s => s.args.to ?? s.email],
  [/^(person[_-]?id|prospect[_-]?id|contact[_-]?id|lead[_-]?id|persona[_-]?id)$/i, s => s.args.person_id],
  [/^(company[_-]?id|account[_-]?id|company)$/i, s => s.args.company_id ?? s.company],
  [/^(subject|title)$/i, s => s.args.subject ?? s.title],
  [/^(body|text|content|message|details|description|summary)$/i, s => s.args.body ?? s.text],
  [/^(in[_-]?reply[_-]?to|reply[_-]?to([_-]?message[_-]?id)?|thread[_-]?id)$/i, s => s.args.in_reply_to],
  [/^(slot|start|start[_-]?(time|at)|starts[_-]?at|time|when|datetime)$/i, s => s.args.slot],
  [/^(stage|status)$/i, s => s.args.stage ?? s.args.status],
  [/^(reason|notes?)$/i, s => s.args.reason],
  [/^(product[_-]?id|product)$/i, s => s.args.product_id],
  [/^(amount|price)$/i, s => s.args.amount],
  [/^channel$/i, () => "approvals"],
];

export class BindingError extends Error {}

/** The world tool's arguments, built from its schema. Only properties the schema names are sent. */
export function buildArgs(tool: WorldTool, s: Source): Record<string, unknown> {
  const props = tool.inputSchema?.properties ?? {};
  const out: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(props)) {
    let v: unknown = name in s.args ? s.args[name] : undefined;
    if (v === undefined) for (const [re, from] of FROM) if (re.test(name)) { v = from(s); if (v !== undefined) break; }
    if (v === undefined) continue;
    const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
    out[name] = type === "array" && !Array.isArray(v) ? [v] : v;
  }
  const missing = (tool.inputSchema?.required ?? []).filter(r => out[r] === undefined);
  if (missing.length) throw new BindingError(`${tool.name} needs ${missing.join(", ")}, which our action does not carry`);
  return out;
}

// ------------------------------------------------------------------ calling

export class WorldToolError extends Error { constructor(message: string, readonly transient: boolean) { super(message); } }
const TRANSIENT = /\b(429|50[234])\b|unavailable|timed? ?out|timeout|temporar|rate.?limit|overloaded|ECONNRESET|ECONNREFUSED|fetch failed|socket/i;

export function resultValue(r: ToolResult): unknown {
  if (r.structuredContent !== undefined) return r.structuredContent;
  const text = r.content?.find(c => c.type === "text")?.text;
  if (text === undefined) return null;
  try { return JSON.parse(text); } catch { return text; }
}

/** One world call, retried with exponential backoff on network errors and transient failures (429, 5xx, timeouts).
 *  A tool's own refusal (bad input, not allowed, phase closed) is not retried. */
export async function callWorld(conn: WorldConn, name: string, args: Record<string, unknown>,
  o: { attempts?: number; baseMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<unknown> {
  const attempts = o.attempts ?? 4, base = o.baseMs ?? 500, sleep = o.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  let last: WorldToolError | undefined;
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await conn.callTool(name, args);
      const value = resultValue(r);
      if (!r.isError) return value;
      const msg = typeof value === "string" ? value : JSON.stringify(value);
      last = new WorldToolError(`${name}: ${msg.slice(0, 300)}`, TRANSIENT.test(msg));
    } catch (e) {
      last = new WorldToolError(`${name}: ${(e as Error).message}`, true);
    }
    if (!last.transient) throw last;
    if (i < attempts - 1) await sleep(base * 2 ** i);
  }
  throw last!;
}

// ------------------------------------------------------------------ sync

const idOf = (v: unknown): string | null => {
  const o = v && typeof v === "object" ? v as Record<string, unknown> : {};
  const id = o.approval_id ?? o.request_id ?? o.id ?? (o.approval as Record<string, unknown> | undefined)?.id;
  return typeof id === "string" || typeof id === "number" ? String(id) : null;
};

export interface SyncOptions {
  db: Db;
  connect?: (w: World) => Promise<WorldConn>;
  toolsFile?: string | null;
  log?: (s: string) => void;
  maxAttempts?: number;   // sync attempts per item before the owner is told (each attempt retries transient errors itself)
  retryMs?: number;       // first wait between sync attempts; doubles each time
  callOptions?: { attempts?: number; baseMs?: number; sleep?: (ms: number) => Promise<void> };
}

export class WorldSync {
  private conn?: { runId: string; conn: WorldConn; tools: WorldTool[] };
  private told = new Set<string>();
  constructor(private o: SyncOptions) {}

  /** Push what is waiting, once. Returns how many items were written to the world. */
  async tick(): Promise<number> {
    const { db } = this.o;
    const runId = openMarketRun(db);
    if (!runId || db.isKilled()) return 0;
    const world = worlds.get(runId);
    if (!world) { this.tellOnce(`world:${runId}:token`, `Market run ${runId}: the world token is not in memory (the operator restarted?), so nothing can be written to the world until the next start_session.`); return 0; }
    const c = await this.connection(runId, world);
    const started = db.get<{ started_at: string }>("SELECT started_at FROM sessions WHERE run_id=?", runId)!.started_at;
    return (await this.pushApprovals(runId, started, c.conn, c.tools)) + (await this.pushActions(runId, started, c.conn, c.tools));
  }

  async run(signal: AbortSignal, everyMs = 500): Promise<void> {
    while (!signal.aborted) {
      try { await this.tick(); }
      catch (e) { (this.o.log ?? console.log)(`world sync: ${(e as Error).message}`); this.conn = undefined; }
      await new Promise(r => setTimeout(r, everyMs));
    }
    await this.conn?.conn.close().catch(() => {});
  }

  private async connection(runId: string, world: World) {
    if (this.conn?.runId === runId) return this.conn;
    await this.conn?.conn.close().catch(() => {});
    const conn = await (this.o.connect ?? connectWorld)(world);
    const tools = await conn.listTools();
    this.conn = { runId, conn, tools };
    if (this.o.toolsFile) {
      mkdirSync(dirname(this.o.toolsFile), { recursive: true });
      writeFileSync(this.o.toolsFile, JSON.stringify({ run_id: runId, listed_at: new Date().toISOString(), tools }, null, 2) + "\n");
    }
    const bound = Object.keys(BINDINGS).map(t => `${t}->${bind(t, tools)?.name ?? "none"}`).join(", ");
    (this.o.log ?? console.log)(`world: ${tools.length} tools listed; bindings ${bound}`);
    return this.conn;
  }

  private async pushApprovals(runId: string, started: string, conn: WorldConn, tools: WorldTool[]): Promise<number> {
    const { db } = this.o;
    const rows = db.all<{ approval_id: string; summary: string; args: string; tool: string; agent_id: string }>(
      `SELECT p.approval_id, p.summary, a.args, a.tool, a.agent_id FROM approvals p JOIN actions a USING (action_key)
       WHERE p.state='pending' AND p.created_at >= ? AND p.approval_id NOT IN (SELECT approval_id FROM world_refs WHERE state IN ('sent','failed','unbound'))
       ORDER BY p.created_at`, started);
    let n = 0;
    for (const r of rows) {
      if (db.isKilled()) break;
      const tool = bind("approval", tools);
      const mark = (state: string, worldId: string | null, error: string | null) =>
        db.run("INSERT INTO world_refs (approval_id, run_id, world_id, world_tool, state, error, updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(approval_id) DO UPDATE SET world_id=excluded.world_id, state=excluded.state, error=excluded.error, updated_at=excluded.updated_at",
          r.approval_id, runId, worldId, tool?.name ?? null, state, error, db.now());
      if (!tool) { mark("unbound", null, "no approvals tool in the world"); this.tellOnce("bind:approval", `The market world has no tool that looks like an approval request; approvals stay local (npm run owner). See data/door/world-tools.json.`); continue; }
      const args = JSON.parse(r.args) as Record<string, unknown>;
      const title = `${r.agent_id} wants to ${r.tool}`;
      try {
        const out = await callWorld(conn, tool.name, buildArgs(tool, { key: r.approval_id, args: { ...args, body: undefined, subject: undefined }, title, text: r.summary }),
          takesKey(tool) ? this.o.callOptions : { ...this.o.callOptions, attempts: 1 });
        mark("sent", idOf(out), null); n++;
      } catch (e) {
        mark("failed", null, (e as Error).message);
        db.run("INSERT INTO owner_notices (action_key, text, created_at) VALUES (?,?,?)", `world-approval:${r.approval_id}`,
          `Approval ${r.approval_id} could not be put to the market world (${(e as Error).message}); decide it with npm run owner.`, db.now());
      }
    }
    return n;
  }

  private async pushActions(runId: string, started: string, conn: WorldConn, tools: WorldTool[]): Promise<number> {
    const { db } = this.o;
    const marks = WORLD_TOOLS.map(() => "?").join(",");
    const rows = db.all<{ action_key: string; tool: string; args: string; attempts: number | null }>(
      `SELECT a.action_key, a.tool, a.args, s.attempts FROM actions a LEFT JOIN world_sync s USING (action_key)
       WHERE a.state='done' AND a.tool IN (${marks}) AND a.created_at >= ? AND (s.state IS NULL OR (s.state='retry' AND s.next_at <= ?))
       ORDER BY a.updated_at`, ...WORLD_TOOLS, started, Date.now());
    let n = 0;
    for (const r of rows) {
      if (db.isKilled()) break;
      const tool = bind(r.tool, tools);
      const attempts = (r.attempts ?? 0) + 1;
      const mark = (state: string, result: unknown, error: string | null, nextAt = 0) =>
        db.run("INSERT INTO world_sync (action_key, run_id, world_tool, state, attempts, next_at, result, error, updated_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(action_key) DO UPDATE SET world_tool=excluded.world_tool, state=excluded.state, attempts=excluded.attempts, next_at=excluded.next_at, result=excluded.result, error=excluded.error, updated_at=excluded.updated_at",
          r.action_key, runId, tool?.name ?? null, state, attempts, nextAt, result === undefined ? null : JSON.stringify(result), error, db.now());
      if (!tool) {
        mark("unbound", undefined, `no world tool for ${r.tool}`);
        this.tellOnce(`bind:${r.tool}`, `The market world has no tool matching ${r.tool}; those actions stay local. See data/door/world-tools.json.`);
        continue;
      }
      let args: Record<string, unknown>;
      try { args = buildArgs(tool, { key: r.action_key, args: JSON.parse(r.args) }); }
      catch (e) { mark("unbound", undefined, (e as Error).message); this.tellOnce(`args:${r.tool}`, `World tool ${tool.name}: ${(e as Error).message}. Those actions stay local until the binding is fixed.`); continue; }
      const keyed = takesKey(tool);
      try {
        // a tool with no idempotency key is called once: after a failure it may still have happened (a 503 after the
        // booking was made), so it is never retried blind; the owner checks the world's state instead
        mark("sent", await callWorld(conn, tool.name, args, keyed ? this.o.callOptions : { ...this.o.callOptions, attempts: 1 }), null); n++;
      } catch (e) {
        if (!keyed) {
          mark("failed", undefined, (e as Error).message);
          db.run("INSERT INTO owner_notices (action_key, text, created_at) VALUES (?,?,?)", `world:${r.action_key}`,
            `${r.tool} (${r.action_key}) failed in the market world (${(e as Error).message}). ${tool.name} takes no idempotency key, so it was not retried: it may or may not have happened. Check the world before doing it again.`, db.now());
          continue;
        }
        const max = this.o.maxAttempts ?? 5;
        if (attempts >= max) {
          mark("failed", undefined, (e as Error).message);
          db.run("INSERT INTO owner_notices (action_key, text, created_at) VALUES (?,?,?)", `world:${r.action_key}`,
            `${r.tool} (${r.action_key}) could not be written to the market world after ${attempts} attempts: ${(e as Error).message}. The service may be down.`, db.now());
        } else mark("retry", undefined, (e as Error).message, Date.now() + (this.o.retryMs ?? 2000) * 2 ** (attempts - 1));
      }
    }
    return n;
  }

  private tellOnce(ref: string, text: string) {
    if (this.told.has(ref) || this.o.db.get("SELECT 1 FROM owner_notices WHERE action_key=?", ref)) { this.told.add(ref); return; }
    this.told.add(ref);
    this.o.db.run("INSERT INTO owner_notices (action_key, text, created_at) VALUES (?,?,?)", ref, text, this.o.db.now());
  }
}

/** The world's approval decision, in our terms: our approval id and approved or rejected, or null when unknown. */
export function approvalDecision(db: Db, p: Record<string, unknown>): { approval_id: string; decision: "approved" | "rejected"; note: string } | null {
  const ids = [p.approval_id, p.request_id, p.id, p.idempotency_key, p.external_id, p.client_ref, (p.approval as Record<string, unknown> | undefined)?.id]
    .filter(v => typeof v === "string" || typeof v === "number").map(String);
  let ours: string | undefined;
  for (const id of ids) {
    ours = db.get<{ approval_id: string }>("SELECT approval_id FROM world_refs WHERE world_id=? OR approval_id=?", id, id)?.approval_id
      ?? db.get<{ approval_id: string }>("SELECT approval_id FROM approvals WHERE approval_id=?", id)?.approval_id;
    if (ours) break;
  }
  if (!ours) return null;
  const raw = String(p.decision ?? p.status ?? p.outcome ?? (p.approved === true ? "approved" : p.approved === false ? "rejected" : "")).toLowerCase();
  const decision = /^(approved?|yes|granted|accept(ed)?|ok)$/.test(raw) ? "approved" : /^(reject(ed)?|denied|deny|no|declined?)$/.test(raw) ? "rejected" : null;
  if (!decision) return null;
  return { approval_id: ours, decision, note: String(p.note ?? p.comment ?? p.reason ?? "decided in the market world") };
}
