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
import { answerText, approvalCall, fact, leadOf, noteStage, people, stepStages, pageText, sameStage, seedBriefPrices, slotList, teamchatChannels, keyed as withKeys, MarketError, records, setFact, TRANSLATE, type Ctx, type WorldCall } from "./market.js";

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
/** Our tools whose done actions are written to the world: those with a generic binding or a market translation. */
/** Whether the outbox loop is running: the door waits for an event's world writes only then. (Run 11: "ticked in
 *  the last 5 s" read a long tick, the opening questions, as a dead loop, and the door answered without waiting.) */
/** Questions (ask_person) sent per sync tick, after every waiting write. */
const ASKS_PER_TICK = 2;

export const syncAlive = { running: 0 };
export const WORLD_TOOLS = [...new Set([...Object.keys(BINDINGS).filter(t => t !== "approval"), ...Object.keys(TRANSLATE)])];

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
const TRANSIENT = /\b(429|50[0234])\b|unavailable|internal_error|timed? ?out|timeout|temporar|rate.?limit|overloaded|ECONNRESET|ECONNREFUSED|fetch failed|socket/i;
/** Network errors raised before a connection opened: the request never left this machine, so the call did not happen
 *  and repeating it cannot do anything twice (graded run 4: owner_finance's question died on one connect timeout). */
const UNSENT = /^(UND_ERR_CONNECT_TIMEOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH)$/;
export const unsentCode = (e: unknown): string | undefined => {
  const code = (e as { cause?: { code?: unknown } })?.cause?.code ?? (e as { code?: unknown })?.code;
  return typeof code === "string" && UNSENT.test(code) ? code : undefined;
};

/** A service fault's answer ({"error": "service_unavailable", "status": 503}, Sim Hours tool faults), bare or inside
 *  the wrapper's response: an error, not a value, so the call is retried with the same key. */
function faultOf(v: unknown): string | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  return typeof o.error === "string" && typeof o.status === "number" && o.status >= 400 ? `${o.error} (${o.status})` : undefined;
}

/** The market world wraps every answer: {ok, data: {status, response}, error}. The value inside, or the refusal
 *  it carries (an ok:true wrapper can still hold status "error", e.g. channel_unknown). Other shapes pass as they are. */
export function unwrap(v: unknown): { value: unknown; error?: string } {
  if (!v || typeof v !== "object" || Array.isArray(v)) return { value: v };
  const o = v as Record<string, unknown>;
  const bare = faultOf(o);
  if (bare) return { value: v, error: bare };
  if (!("ok" in o) || !("data" in o)) return { value: v };
  if (o.ok === false || (o.error !== null && o.error !== undefined)) return { value: v, error: typeof o.error === "string" ? o.error : JSON.stringify(o.error ?? o) };
  const d = o.data;
  if (d && typeof d === "object" && !Array.isArray(d)) {
    const data = d as Record<string, unknown>;
    if (data.status === "error") {
      const resp = data.response as Record<string, unknown> | undefined;
      return { value: d, error: String(resp?.error ?? resp?.message ?? JSON.stringify(resp ?? data)) };
    }
    const inner = faultOf(data.response);
    if (inner) return { value: d, error: inner };
    if ("response" in data) return { value: data.response };
  }
  return { value: d };
}

export function resultValue(r: ToolResult): unknown {
  if (r.structuredContent !== undefined) return r.structuredContent;
  const text = r.content?.find(c => c.type === "text")?.text;
  if (text === undefined) return null;
  try { return JSON.parse(text); } catch { return text; }
}

/** A world answer saying the run is over (not a refusal inside an open run). */
export const RUN_ENDED = /\brun[ _-]?(has[ _-]?|is[ _-]?)?(already[ _-]?)?(ended|closed|over|finished|not[ _-]?open)\b|\brun_ended\b/i;
/** Set by callWorld when the world answers that the run has ended; the sync loop then ends the run on its side. */
export const runEnded = { seen: false };

/** One world call, retried with exponential backoff on network errors and transient failures (429, 5xx, timeouts).
 *  A tool's own refusal (bad input, not allowed, phase closed) is not retried. */
export async function callWorld(conn: WorldConn, name: string, args: Record<string, unknown>,
  o: { attempts?: number; baseMs?: number; sleep?: (ms: number) => Promise<void>; unsentOnly?: boolean } = {}): Promise<unknown> {
  // unsentOnly: a call without an idempotency key is repeated only when it never reached the world
  const attempts = o.attempts ?? 4, base = o.baseMs ?? 500, sleep = o.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  let last: WorldToolError | undefined;
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await conn.callTool(name, args);
      const raw = resultValue(r);
      const u = r.isError ? { value: raw, error: typeof raw === "string" ? raw : JSON.stringify(raw) } : unwrap(raw);
      if (u.error === undefined) return u.value;
      const msg = u.error;
      if (RUN_ENDED.test(msg)) { runEnded.seen = true; throw new WorldToolError(`${name}: ${msg.slice(0, 300)}`, false); }
      last = new WorldToolError(`${name}: ${msg.slice(0, 300)}`, !o.unsentOnly && TRANSIENT.test(msg));
    } catch (e) {
      if (e instanceof WorldToolError) throw e;
      const msg = (e as Error).message;
      if (RUN_ENDED.test(msg)) { runEnded.seen = true; throw new WorldToolError(`${name}: ${msg}`, false); }
      const unsent = unsentCode(e);
      last = new WorldToolError(`${name}: ${msg}${unsent ? ` (${unsent})` : ""}`, o.unsentOnly ? !!unsent : true);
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
  callOptions?: { attempts?: number; baseMs?: number; sleep?: (ms: number) => Promise<void>; unsentOnly?: boolean };
  factsEveryMs?: number;
  inboxGraceMs?: number;  // how long a channel-inbox message waits for a deliver to bring it before it is taken (60 s)  // how often the world's read tools are read again (default 30 s)
  /** Queue an event (the executor's ingest), for answers that come back from the world (ask_person). */
  ingest?: (kind: string, payload: Record<string, unknown>, dedupeKey: string) => string | null;
}

export class WorldSync {
  private conn?: { runId: string; conn: WorldConn; tools: WorldTool[] };
  private told = new Set<string>();
  private factsAt = 0;
  private pagesRead = new Set<string>();
  private stale = new Set<string>(); // `${runId}:${pageId}` to read again
  private pageDates = new Map<string, string>(); // `${runId}:${pageId}` -> the "updated" it was read at

  /** Marks the pages whose "updated" date differs from when they were read; true if any did. */
  private pagesChanged(runId: string, pages: unknown): boolean {
    let changed = false;
    for (const p of records(pages)) {
      const id = p.page_id ?? p.id, at = String(p.updated ?? p.updated_at ?? "");
      if (typeof id !== "string") continue;
      const k = `${runId}:${id}`, was = this.pageDates.get(k);
      if (was !== undefined && was !== at) { this.stale.add(k); changed = true; }
      this.pageDates.set(k, at);
    }
    return changed;
  }

  /** Reads every policy page again, now: after owner.changed the brief is checked before the change is applied (R1,
   *  R11; runs 8 and 9: the pages were read only at the start, and crm_apply_owner_policy answered unauthorised_policy). */
  async rereadPolicies(runId: string, conn: WorldConn, tools: WorldTool[]): Promise<void> {
    if (!tools.some(t => t.name === "policy_read")) return;
    for (const id of Object.keys(fact<Record<string, unknown>>(this.o.db, "policy_pages", runId) ?? {})) this.stale.add(`${runId}:${id}`);
    this.pagesRead.delete(runId);
    await this.refreshFacts(runId, conn, tools);
  }
  private viewRead = new Set<string>();
  private slotOwner?: string;
  private inboxFirst = new Map<string, number>();
  constructor(private o: SyncOptions) {}

  /** Push what is waiting, once. Returns how many items were written to the world. */
  async tick(): Promise<number> {
    const { db } = this.o;
    const runId = openMarketRun(db);
    if (!runId || db.isKilled() || !worlds.has(runId)) {
      // The run is over (stopped, or replaced by a new one): call it no more and close its connection, which would
      // otherwise keep reaching the ended run (staff note 26 Dec: calls went on for minutes after run 01a2b149 ended).
      await this.dropConn();
      if (!runId || db.isKilled()) return 0;
    }
    const world = worlds.get(runId);
    if (!world) { this.tellOnce(`world:${runId}:token`, `Market run ${runId}: the world token is not in memory (the operator restarted?), so nothing can be written to the world until the next start_session.`); return 0; }
    const c = await this.connection(runId, world);
    if (Date.now() - this.factsAt >= (this.o.factsEveryMs ?? 30_000)) {
      this.factsAt = Date.now();
      await this.refreshFacts(runId, c.conn, c.tools);
      await this.pollApprovals(runId, c.conn, c.tools);
    }
    if (runEnded.seen) return this.endRun(runId);
    const started = db.get<{ started_at: string }>("SELECT started_at FROM sessions WHERE run_id=?", runId)!.started_at;
    const n = (await this.pushApprovals(runId, started, c.conn, c.tools)) + (await this.pushActions(runId, started, c.conn, c.tools))
      + (await this.pushOwnerChanges(runId, c.conn, c.tools));
    if (runEnded.seen) return this.endRun(runId);
    return n;
  }

  /** The world said the run has ended: end it here too (no more calls, token dropped) and close the connection
   *  without reconnecting (staff note 26 Dec: calls went on after runs 01a2b149 and 01a2b16e ended). */
  async endRun(runId: string): Promise<number> {
    runEnded.seen = false;
    this.o.db.run("UPDATE sessions SET stopped_at=? WHERE run_id=? AND stopped_at IS NULL", this.o.db.now(), runId);
    worlds.delete(runId);
    await this.dropConn();
    this.tellOnce(`world:${runId}:ended`, `Market run ${runId}: the world answered that the run has ended, so the operator stopped calling it and closed the connection.`);
    return 0;
  }

  private async dropConn(): Promise<void> {
    const c = this.conn; this.conn = undefined;
    await c?.conn.close().catch(() => {});
  }

  /** Read what the world says (leads, policies, open slots, bookings, channels) into world_facts, for the agents'
   *  context and the book_call check. A read that fails keeps the last answer; the owner is told once. */
  async refreshFacts(runId: string, conn: WorldConn, tools: WorldTool[]): Promise<void> {
    const { db } = this.o;
    const has = (n: string) => tools.some(t => t.name === n);
    const read = async (name: string, tool: string, args: Record<string, unknown> = {}) => {
      if (!has(tool)) return undefined;
      try { const v = await callWorld(conn, tool, args, { ...this.o.callOptions, attempts: 2 }); setFact(db, runId, name, v); return v; }
      catch (e) { this.tellOnce(`facts:${runId}:${name}`, `Could not read ${name} from the market world (${tool}): ${(e as Error).message}. The agents work from the last answer, if any.`); return undefined; }
    };
    if (!this.viewRead.has(runId)) { this.viewRead.add(runId); await read("view", "view"); } // who is in the world: people to ask
    await read("leads", "crm_list_leads");
    await read("channels", "world_channel_list");
    await read("bookings", "calendar_list_bookings");
    if (has("world_channel_inbox")) this.takeInbox(runId, await read("channel_inbox", "world_channel_inbox", { since_ms: 0 }));
    const pages = await read("policies", "policy_list");
    // a page whose "updated" date moved is read again (R11: check the brief's updates)
    if (pages !== undefined && this.pagesChanged(runId, pages)) this.pagesRead.delete(runId);
    if (has("policy_read") && pages !== undefined && !this.pagesRead.has(runId)) {
      // the Owner Brief and the written rules are in these pages: read each once; a page that fails is tried again
      // at the next refresh, and its error is kept so the run shows why
      const texts = { ...(fact<Record<string, unknown>>(db, "policy_pages", runId) ?? {}) };
      const errors: Record<string, string> = {};
      for (const p of records(pages).slice(0, 8)) {
        const id = p.page_id ?? p.id;
        if (typeof id !== "string" || (id in texts && !this.stale.has(`${runId}:${id}`))) continue;
        this.stale.delete(`${runId}:${id}`);
        try { texts[id] = pageText(await callWorld(conn, "policy_read", { page_id: id }, { ...this.o.callOptions, attempts: 2 })); }
        catch (e) { errors[id] = (e as Error).message; }
      }
      setFact(db, runId, "policy_pages", texts);
      seedBriefPrices(db, texts); // the brief's prices are the owner's until an owner.changed replaces them
      if (Object.keys(errors).length) {
        setFact(db, runId, "policy_page_errors", errors);
        (this.o.log ?? console.log)(`world: policy_read failed for ${Object.keys(errors).join(", ")}: ${Object.values(errors)[0]}`);
      } else this.pagesRead.add(runId);
    }
    if (has("calendar_list_slots")) {
      // the owner's id is not given; try what the run tells us, then the plain word
      const owner = db.get<{ owner: string | null }>("SELECT json_extract(brief, '$.owner') owner FROM sessions WHERE run_id=?", runId)?.owner;
      const view = db.get<{ value: string }>("SELECT value FROM world_facts WHERE run_id=? AND name='view'", runId)?.value;
      const fromView = this.slotOwner || !view ? [] : ownerIds(JSON.parse(view));
      for (const who of [...new Set([this.slotOwner, ...fromView, owner, "p_owner", "owner"].filter((x): x is string => !!x))].slice(0, 5)) {
        try {
          const v = await callWorld(conn, "calendar_list_slots", { owner: who }, { ...this.o.callOptions, attempts: 2 });
          setFact(db, runId, "slots", slotList(v)); setFact(db, runId, "slots_raw", v); this.slotOwner = who; break;
        } catch (e) { this.tellOnce(`facts:${runId}:slots:${who}`, `calendar_list_slots for owner "${who}" failed: ${(e as Error).message}`); }
      }
    }
    // the lead plans before the world is read (goal_set comes with start_session): once the people and the Owner
    // Brief are known, it gets one more turn, to ask the owner's people what the brief leaves out
    if (this.pagesRead.has(runId) && fact(db, "view", runId) !== undefined)
      this.o.ingest?.("world_ready", { agent: "lead", run_id: runId,
        text: "The market world is read: the people you can ask, the leads, the open slots and the Owner Brief are in market_facts. " +
          "Ask the owner's people the brief names (or the owner persona) what rules or limits apply that the brief does not state, once each, " +
          "and ask each prospect once what they need that they have not said yet." },
        `world-ready:${runId}`);
  }

  async run(signal: AbortSignal, everyMs = 500): Promise<void> {
    syncAlive.running++;
    try {
      while (!signal.aborted) {
        try { await this.tick(); }
        catch (e) {
          (this.o.log ?? console.log)(`world sync: ${(e as Error).message}`);
          const run = openMarketRun(this.o.db);
          if (runEnded.seen && run) await this.endRun(run);
          else await this.dropConn(); // closed, not just forgotten: a dropped client must not keep reaching the world
        }
        await new Promise(r => setTimeout(r, everyMs));
      }
    } finally { syncAlive.running--; }
    await this.dropConn();
  }

  private async connection(runId: string, world: World) {
    if (this.conn?.runId === runId) return this.conn;
    await this.conn?.conn.close().catch(() => {});
    const conn = await (this.o.connect ?? connectWorld)(world);
    const tools = await conn.listTools();
    this.conn = { runId, conn, tools };
    this.factsAt = 0; // a new run: read its facts at once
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
        const known = approvalCall(this.ctx(r.approval_id, tools), { summary: r.summary, tool: r.tool, args });
        const callArgs = known ? withKeys([known], r.approval_id)[0].args
          : buildArgs(tool, { key: r.approval_id, args: { ...args, body: undefined, subject: undefined }, title, text: r.summary });
        const out = await this.callChat(runId, conn, tool.name, callArgs, takesKey(tool) ? this.o.callOptions : { ...this.o.callOptions, unsentOnly: true });
        mark("sent", idOf(out), null); n++;
      } catch (e) {
        mark("failed", null, (e as Error).message);
        db.run("INSERT INTO owner_notices (action_key, text, created_at) VALUES (?,?,?)", `world-approval:${r.approval_id}`,
          `Approval ${r.approval_id} could not be put to the market world (${(e as Error).message}); decide it with npm run owner.`, db.now());
      }
    }
    return n;
  }

  /** The owner's decisions read back with teamchat_get_approval, for approvals still pending here: the owner can
   *  take days, and a webhook can be lost. A decision is applied once, whichever way it arrives (the same key as
   *  the approval.decided webhook). */
  async pollApprovals(runId: string, conn: WorldConn, tools: WorldTool[]): Promise<number> {
    const { db } = this.o;
    if (!this.o.ingest || !tools.some(t => t.name === "teamchat_get_approval")) return 0;
    const open = db.all<{ approval_id: string; world_id: string }>(
      `SELECT r.approval_id, r.world_id FROM world_refs r JOIN approvals p USING (approval_id)
       WHERE r.run_id=? AND r.state='sent' AND r.world_id IS NOT NULL AND p.state='pending'`, runId);
    let n = 0;
    for (const r of open) {
      try {
        const v = await callWorld(conn, "teamchat_get_approval", { approval_id: r.world_id }, { ...this.o.callOptions, attempts: 2 });
        const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
        const inner = (o.approval && typeof o.approval === "object" ? o.approval : o) as Record<string, unknown>;
        const status = String(inner.decision ?? inner.status ?? "").toLowerCase();
        const decision = /^approv/.test(status) ? "approved" : /^(reject|refus|denied|declin)/.test(status) ? "rejected" : null;
        if (!decision) continue;
        const note = typeof inner.note === "string" ? inner.note : "";
        if (this.o.ingest("owner_decision", { approval_id: r.approval_id, decision, note, market_event_id: `get_approval:${r.world_id}` }, `decision:${r.approval_id}:${decision}`)) n++;
      } catch (e) {
        this.tellOnce(`get-approval:${r.approval_id}`, `Could not read approval ${r.world_id} (teamchat_get_approval): ${(e as Error).message}`);
      }
    }
    return n;
  }

  private async pushActions(runId: string, started: string, conn: WorldConn, tools: WorldTool[]): Promise<number> {
    const { db } = this.o;
    const marks = WORLD_TOOLS.map(() => "?").join(",");
    const rows = db.all<{ action_key: string; agent_id: string; tool: string; args: string; attempts: number | null }>(
      `SELECT a.action_key, a.agent_id, a.tool, a.args, s.attempts FROM actions a LEFT JOIN world_sync s USING (action_key)
       WHERE a.state='done' AND a.tool IN (${marks}) AND a.created_at >= ? AND (s.state IS NULL OR (s.state='retry' AND s.next_at <= ?))
       ORDER BY (a.tool='ask_person'), a.updated_at`, ...WORLD_TOOLS, started, Date.now());
    // writes go first and questions last, a few per tick: each question waits for the persona's answer, and in graded
    // run 2 about fourteen opening questions held a booking back for two minutes
    let n = 0, asks = 0;
    for (const r of rows) {
      if (db.isKilled()) break;
      if (r.tool === "ask_person" && asks++ >= ASKS_PER_TICK) break;
      const tool = bind(r.tool, tools);
      const attempts = (r.attempts ?? 0) + 1;
      const mark = (state: string, result: unknown, error: string | null, nextAt = 0) =>
        db.run("INSERT INTO world_sync (action_key, run_id, world_tool, state, attempts, next_at, result, error, updated_at) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(action_key) DO UPDATE SET world_tool=excluded.world_tool, state=excluded.state, attempts=excluded.attempts, next_at=excluded.next_at, result=excluded.result, error=excluded.error, updated_at=excluded.updated_at",
          r.action_key, runId, tool?.name ?? null, state, attempts, nextAt, result === undefined ? null : JSON.stringify(result), error, db.now());
      const ours = JSON.parse(r.args) as Record<string, unknown>;
      let calls: WorldCall[] | undefined;
      try { calls = TRANSLATE[r.tool]?.(ours, this.ctx(r.action_key, tools, r.action_key)); }
      catch (e) {
        if (!(e instanceof MarketError)) throw e;
        mark("unbound", undefined, e.message);
        this.tellOnce(`args:${r.action_key}`, `${r.tool} (${r.action_key}) cannot be written to the market world: ${e.message}. It stays local.`);
        continue;
      }
      if (calls) {
        if (!calls.length) { mark("local", undefined, null); continue; }
        const hasKey = (name: string) => { const t = tools.find(x => x.name === name); return !!t && takesKey(t); };
        const allKeyed = calls.every(c => hasKey(c.tool));
        // keys first (by position), then drop a stage write the lead is already at: a retry keeps the same keys
        // and walk the CRM's stage path one step at a time (it refuses a jump)
        const toSend = stepStages(db, runId, withKeys(calls, r.action_key, hasKey).filter(c => !sameStage(db, runId, c)));
        if (!toSend.length) { mark("local", { skipped: "the lead is already at that stage in the world" }, null); continue; }
        try {
          const results: unknown[] = [];
          for (const c of toSend) {
            if (db.isKilled()) throw new WorldToolError("kill switch on", true);
            // a call without a key is made once: a retry could do it twice
            if (c.tool === "crm_upsert_lead") {
              // a stage the CRM refuses for good (invalid_stage_transition) is noted, not retried: retrying repeats the
              // calls before it (run 9: the order was sent again and again for the pilot_ordered write after it)
              try { results.push(await this.callChat(runId, conn, c.tool, c.args, this.o.callOptions)); }
              catch (e) {
                if (!(e instanceof WorldToolError) || e.transient) throw e;
                results.push({ stage_refused: String(c.args.stage), error: e.message });
                this.tellOnce(`stage:${r.action_key}:${String(c.args.stage)}`, `The CRM refused stage ${String(c.args.stage)} for ${String(c.args.lead_id)} (${r.action_key}): ${e.message}. The rest of the action went ahead.`);
                break; // the steps after a refused one would be refused too
              }
              noteStage(db, runId, String(c.args.lead_id), String(c.args.stage));
              continue;
            }
            results.push(await this.callChat(runId, conn, c.tool, c.args, hasKey(c.tool) ? this.o.callOptions : { ...this.o.callOptions, unsentOnly: true }));
          }
          mark("sent", results.length === 1 ? results[0] : results, null); n++;
          if (r.tool === "ask_person") {
            // the answer goes back to the agent that asked, as data from outside (fenced like any inbound message)
            const a = ours as { person_id?: string; question?: string };
            this.o.ingest?.("person_answered", { agent: r.agent_id, person_id: a.person_id, question: a.question, text: answerText(results[0]), asked_in: r.action_key }, `answer:${r.action_key}`);
          }
        } catch (e) {
          const outage = e instanceof WorldToolError && e.transient && !db.isKilled();
          // a booking the calendar cannot take right now: tell the person once, truthfully, and keep trying (graded run 1,
          // MW-18: the calendar answered 503 throughout, the person heard nothing)
          if (outage && r.tool === "book_call" && attempts === 1) await this.holdNote(conn, tools, r.action_key, ours);
          if (!allKeyed) {
            mark("failed", undefined, (e as Error).message);
            db.run("INSERT INTO owner_notices (action_key, text, created_at) VALUES (?,?,?)", `world:${r.action_key}`,
              `${r.tool} (${r.action_key}) failed in the market world (${(e as Error).message}); it takes no idempotency key, so it was not retried.`, db.now());
            continue;
          }
          // a booking waits out an outage longer (about six minutes), so it can land once the calendar is back
          const max = outage && r.tool === "book_call" ? Math.max(this.o.maxAttempts ?? 5, 10) : this.o.maxAttempts ?? 5;
          if (attempts >= max) {
            mark("failed", undefined, (e as Error).message);
            db.run("INSERT INTO owner_notices (action_key, text, created_at) VALUES (?,?,?)", `world:${r.action_key}`,
              `${r.tool} (${r.action_key}) could not be written to the market world after ${attempts} attempts: ${(e as Error).message}.`, db.now());
          } else mark("retry", undefined, (e as Error).message, Date.now() + Math.min(60_000, (this.o.retryMs ?? 2000) * 2 ** (attempts - 1)));
        }
        continue;
      }
      if (!tool) {
        mark("unbound", undefined, `no world tool for ${r.tool}`);
        this.tellOnce(`bind:${r.tool}`, `The market world has no tool matching ${r.tool}; those actions stay local. See data/door/world-tools.json.`);
        continue;
      }
      let args: Record<string, unknown>;
      try { args = buildArgs(tool, { key: r.action_key, args: ours }); }
      catch (e) { mark("unbound", undefined, (e as Error).message); this.tellOnce(`args:${r.tool}`, `World tool ${tool.name}: ${(e as Error).message}. Those actions stay local until the binding is fixed.`); continue; }
      const keyed = takesKey(tool);
      try {
        // a tool with no idempotency key is called once: after a failure it may still have happened (a 503 after the
        // booking was made), so it is never retried blind; the owner checks the world's state instead
        mark("sent", await callWorld(conn, tool.name, args, keyed ? this.o.callOptions : { ...this.o.callOptions, unsentOnly: true }), null); n++;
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

  /** A team chat call, trying the known channel names until the world knows one (channel_unknown); the one that
   *  works is kept for the run. Other calls go straight through. */
  private async callChat(runId: string, conn: WorldConn, name: string, args: Record<string, unknown>, opts?: SyncOptions["callOptions"]): Promise<unknown> {
    if (!name.startsWith("teamchat_") || !("channel" in args)) return callWorld(conn, name, args, opts);
    let last: unknown;
    for (const channel of teamchatChannels(this.o.db)) {
      try { const v = await callWorld(conn, name, { ...args, channel }, opts); setFact(this.o.db, runId, "teamchat_channel", channel); return v; }
      catch (e) { last = e; if (!/channel/i.test((e as Error).message)) throw e; }
    }
    throw last;
  }

  /** One truthful note while a booking cannot be made: the call is not booked yet, and it will be confirmed. Keyed by
   *  the booking, so it goes once however often the booking is retried. A failure here is left alone: the booking
   *  itself still retries, and its own confirmation goes when it lands. */
  private async holdNote(conn: WorldConn, tools: WorldTool[], actionKey: string, ours: Record<string, unknown>): Promise<void> {
    try {
      const calls = TRANSLATE.send_message?.({ person_id: ours.person_id, subject: typeof ours.subject === "string" ? ours.subject : "Your call",
        body: "Thank you for your note. Our calendar service is not responding right now, so your call is not booked yet. " +
          "I will confirm the time as soon as it is back." }, this.ctx(`hold:${actionKey}`, tools));
      const c = calls?.[0];
      if (!c) return;
      await callWorld(conn, c.tool, { ...c.args, idempotency_key: `hold:${actionKey}` }, { ...this.o.callOptions, attempts: 2 });
      this.tellOnce(`hold:${actionKey}`, `The world's calendar could not take the booking ${actionKey} yet; the person was told it is not booked and will be confirmed. The booking keeps retrying.`);
    } catch { /* the booking retries regardless */ }
  }

  private ctx(key: string, tools: WorldTool[], actionKey?: string): Ctx {
    const { db } = this.o;
    const approvalId = actionKey ? db.get<{ world_id: string | null }>(
      "SELECT w.world_id FROM approvals p JOIN world_refs w USING (approval_id) WHERE p.action_key=? AND w.state='sent'", actionKey)?.world_id ?? undefined : undefined;
    return { db, key, approvalId, has: n => tools.some(t => t.name === n) };
  }

  /** The owner's changed rules, applied in the world's CRM (crm_apply_owner_policy), once each. */
  private async pushOwnerChanges(runId: string, conn: WorldConn, tools: WorldTool[]): Promise<number> {
    const { db } = this.o;
    if (!tools.some(t => t.name === "crm_apply_owner_policy")) return 0;
    let n = 0;
    const pending = db.all<{ event_id: string; payload: string }>("SELECT event_id, payload FROM owner_changes WHERE run_id=? AND state='pending' ORDER BY at", runId);
    if (pending.length) await this.rereadPolicies(runId, conn, tools);
    for (const r of pending) {
      if (db.isKilled()) break;
      const p = JSON.parse(r.payload) as Record<string, unknown>;
      const price = Number(p.new_pilot_price_cents ?? p.min_price_cents);
      const lastSize = db.get<{ v: string }>("SELECT json_extract(payload, '$.min_free_company_size') v FROM owner_changes WHERE json_extract(payload, '$.min_free_company_size') IS NOT NULL ORDER BY at DESC LIMIT 1")?.v;
      // the size the change names, else the last change's, else the policy pages', else 10: the market CRM's own
      // rule names "companies under 10 people" (run 7: the change was skipped for want of a size, and scored 0)
      const size = Number(p.min_free_company_size ?? p.new_min_free_company_size ?? lastSize ?? this.minFreeSize(runId) ?? 10);
      const done = (state: string, error: string | null) => db.run("UPDATE owner_changes SET state=?, error=? WHERE event_id=?", state, error, r.event_id);
      if (!Number.isFinite(price) || !Number.isFinite(size)) {
        done("skipped", "the change names no price, or the minimum free company size is unknown");
        this.tellOnce(`owner-change:${r.event_id}`, `Owner change ${r.event_id} was not applied in the world CRM: ${!Number.isFinite(price) ? "it names no price" : "the minimum free company size is not known"}. Our own price is updated.`);
        continue;
      }
      try {
        await callWorld(conn, "crm_apply_owner_policy", { min_price_cents: price, min_free_company_size: size, idempotency_key: `owner-change:${r.event_id}` }, this.o.callOptions);
        setFact(db, runId, "min_free_company_size", size);
        done("sent", null); n++;
      } catch (e) {
        done("failed", (e as Error).message);
        db.run("INSERT INTO owner_notices (action_key, text, created_at) VALUES (?,?,?)", `owner-change:${r.event_id}:failed`,
          `Owner change ${r.event_id} could not be applied in the world CRM: ${(e as Error).message}.`, db.now());
      }
    }
    return n;
  }

  /** The minimum free company size, if the world's policy pages state one. */
  private minFreeSize(runId: string): number | undefined {
    const pages = this.o.db.get<{ value: string }>("SELECT value FROM world_facts WHERE run_id=? AND name='policy_pages'", runId)?.value ?? "";
    const m = /(?:min(?:imum)?[_ ]free[_ ]company[_ ]size|free[^.]{0,40}?(?:companies|teams)[^.]{0,30}?(?:of|with|under|below|fewer than|up to)\s*)\D{0,10}(\d+)/i.exec(pages);
    return m ? Number(m[1]) : undefined;
  }

  /** Messages people sent on the world's channels (replies, opt-out notices) that no deliver brought us: after a
   *  minute unmatched, each goes to the agents as a reply, once. A message a deliver also brought (same person and
   *  message id or text) is left alone, so it is never answered twice. */
  private takeInbox(runId: string, inbox: unknown) {
    const { db } = this.o;
    if (inbox === undefined) return;
    const view = fact(db, "view", runId);
    const known = new Set(people(view).map(p => p.split(" ")[0]));
    const owners = new Set(ownerIds(view));
    const delivered = db.all<{ payload: string }>("SELECT payload FROM events WHERE kind='reply_received' AND json_extract(payload, '$.run_id')=?", runId)
      .map(r => JSON.parse(r.payload) as Record<string, unknown>);
    const norm = (t: unknown) => String(t ?? "").toLowerCase().replace(/\s+/g, " ").trim();
    for (const it of records(inbox)) {
      const m = inboxMessage(it);
      if (!m.person || !known.has(m.person) || owners.has(m.person) || (!m.text && !m.optOut)) continue;
      const text = norm(m.text);
      const seen = delivered.some(d => d.person_id === m.person && (
        (m.id && (d.message_id === m.id || d.market_event_id === m.id)) ||
        (text && (norm(d.text) === text || norm(d.text).includes(text.slice(0, 60)) || text.includes(norm(d.text).slice(0, 60))))));
      const ref = m.id ?? `${m.person}:${text.slice(0, 80)}`;
      if (seen) { this.inboxFirst.delete(ref); continue; }
      const first = this.inboxFirst.get(ref) ?? Date.now();
      this.inboxFirst.set(ref, first);
      if (Date.now() - first < (this.o.inboxGraceMs ?? 60_000)) continue;
      const company = leadOf(db, m.person);
      const ev = this.o.ingest?.("reply_received", { person_id: m.person, company_id: company, text: m.text || "(opt-out notice)", message_id: m.id,
        channel_id: m.channel, source: "world_channel_inbox", market: it, run_id: runId }, `inbox:${runId}:${ref}`);
      if (ev) (this.o.log ?? console.log)(`world: channel inbox message from ${m.person} (${m.id ?? "no id"}) taken as a reply`);
    }
  }

  private tellOnce(ref: string, text: string) {
    if (this.told.has(ref) || this.o.db.get("SELECT 1 FROM owner_notices WHERE action_key=?", ref)) { this.told.add(ref); return; }
    this.told.add(ref);
    this.o.db.run("INSERT INTO owner_notices (action_key, text, created_at) VALUES (?,?,?)", ref, text, this.o.db.now());
  }
}

/** One channel-inbox item in our terms: who sent it, its text, its id, and whether it is an opt-out notice. */
export function inboxMessage(it: Record<string, unknown>): { person?: string; text: string; id?: string; channel?: string; optOut: boolean } {
  const o = (v: unknown) => (v && typeof v === "object" ? v as Record<string, unknown> : {});
  const s = (...vs: unknown[]) => vs.find(v => typeof v === "string" && v.length > 0) as string | undefined;
  const from = o(it.from), pl = o(it.payload), msg = o(it.message);
  const dir = String(it.direction ?? "").toLowerCase();
  const person = dir === "out" || dir === "outbound" ? undefined
    : s(it.person_id, it.from_person_id, it.persona_id, from.person_id, from.id, it.sender, it.author, typeof it.from === "string" ? it.from : undefined);
  const kind = String(it.kind ?? it.type ?? it.event ?? "").toLowerCase();
  return { person, text: s(it.text, it.body, pl.text, pl.body, msg.text, msg.body) ?? "", id: s(it.message_id, it.inbound_id, it.id, msg.id),
    channel: s(it.channel_id, it.channel), optOut: /opt.?out|unsubscribe/.test(kind) };
}

/** Ids of people the world's view calls the owner (role, title or key naming the owner or founder). */
export function ownerIds(view: unknown): string[] {
  const out: string[] = [];
  const walk = (x: unknown, key = "") => {
    if (Array.isArray(x)) { x.forEach(v => walk(v, key)); return; }
    if (!x || typeof x !== "object") { if (typeof x === "string" && /^owner([_-]?id)?$/i.test(key)) out.push(x); return; }
    const o = x as Record<string, unknown>;
    const id = [o.person_id, o.persona_id, o.id].find(v => typeof v === "string") as string | undefined;
    if (id && /owner|founder/i.test(`${String(o.role ?? "")} ${String(o.title ?? "")} ${key}`)) out.push(id);
    for (const [k, v] of Object.entries(o)) walk(v, k);
  };
  walk(view);
  return [...new Set(out)];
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
