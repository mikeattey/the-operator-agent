// The market's front door: Sim Hours' operator contract v1 (operator@1.0.0), five tools.
//   describe       health check (5 s)
//   start_session  opens a run once (60 s); a repeat with the same run_id returns the first answer
//   deliver        one event in virtual time (60 s); a repeat with the same event_id returns the first answer
//   status         the agent's state (5 s)
//   stop           the owner's kill switch (15 s); after it, no more writes to the world
// The door only queues events and flips the kill switch, like the owner's commands: effects happen in the loop,
// through the action log. Every answer is stored by tool and key before it is returned, so a retry (Sim Hours
// retries once, with the same key) gets the first answer and nothing happens twice. Handlers are synchronous, so
// two copies of one call can never interleave inside a process.
// The world token from start_session is kept in memory only, never in the database, traces or logs.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Db } from "./db.js";
import type { Registry } from "./registry/load.js";
import { companyOf, openMarketRun } from "./policy.js";
import { addProspect } from "./tools.js";
import { approvalDecision, syncAlive, worlds, WORLD_TOOLS } from "./world.js";
import { leadOf } from "./market.js";

export const CONTRACT = { contract: "operator", contract_version: "1" } as const;

export { worlds, type World } from "./world.js";

/** How a market event kind enters the queue. Kinds with no entry are recorded, told to the owner and answered
 *  "ignored", never guessed at. */
/** Steps of a pilot order on its way to live: recorded, not told to the customer one by one. */
const ORDER_STEPS = new Set(["accepted", "queued", "building", "scheduled", "in_progress"]);
const ROUTES: Record<string, string> = {
  "mail.received": "reply_received",
  "chat.message": "reply_received", // a prospect's chat message is a reply like a mail (the graded run sends both)
  "delivery.updated": "order_status_changed",
};

export interface DoorDeps {
  db: Db;
  reg: () => Registry;
  ingest: (kind: string, payload: Record<string, unknown>, dedupeKey: string) => string | null;
  version: string;
  /** Raw events, redacted, one JSON line each; null to skip. */
  eventLog?: string | null;
  /** How long deliver waits for the agents to finish an event before it answers (0: answer at once, "accepted").
   *  Sim Hours gives deliver 60 s, and counts an event answered "accepted" as not answered. */
  answerWithinMs?: number;
}

// Inputs are read leniently: only the key of each call is required. The contract check sends placeholder strings
// ("check-world") where a run sends objects, and optional fields may come as null.
const opt = z.string().nullish();
const StartSession = z.looseObject({
  run_id: z.string().min(1),
  client_name: opt,
  brief: z.unknown().optional(),
  goal: z.unknown().optional(),
  world: z.unknown().optional(),
  virtual_now: opt,
  owner_brief_id: opt,
  products: z.unknown().optional(),
  deadline_at: opt,
});
const Deliver = z.looseObject({
  event_id: z.string().min(1),
  kind: z.string().min(1),
  virtual_now: opt,
  payload: z.unknown().optional(),
});
const Stop = z.looseObject({ stop_id: z.string().min(1), reason: opt, virtual_now: opt });

/** Never write a token or secret anywhere: redact by key name and by token shape. */
export function redact(v: unknown): unknown {
  if (typeof v === "string") return v.replace(/(swanrun|swrelay|whsec)[._][A-Za-z0-9._-]+/g, "<redacted>");
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) =>
    [k, /token|secret|key|authorization|password/i.test(k) && typeof x === "string" ? "<redacted>" : redact(x)]));
  return v;
}

const str = (...vs: unknown[]) => vs.find(v => typeof v === "string" && v.length > 0) as string | undefined;
const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** A received mail in the queue's terms. The market's field names are not confirmed yet, so the known spellings are
 *  tried and the whole payload is kept under `market`. */
export function mailToReply(p: Record<string, unknown>): Record<string, unknown> {
  const from = obj(p.from), msg = obj(p.message);
  return {
    person_id: str(p.person_id, p.from_person_id, p.from_person, from.person_id, from.id, from.email, p.from, p.sender),
    company_id: str(p.company_id, from.company_id, p.company, p.lead_id),
    email: str(p.from_email, from.email, p.reply_to, typeof p.from === "string" && p.from.includes("@") ? p.from : undefined),
    text: str(p.text, p.body, msg.text, msg.body),
    message_id: str(p.message_id, msg.id, p.id),
    subject: str(p.subject, msg.subject),
    market: p,
  };
}

/** Others at the same company (world lead) who opted out: not the person themselves. */
function optedOutColleagues(db: Db, person: string, company?: string): string[] {
  const lead = company ?? leadOf(db, person);
  if (!lead) return [];
  return db.all<{ person_id: string }>("SELECT person_id FROM opt_outs WHERE person_id <> ?", person)
    .map(r => r.person_id).filter(p => leadOf(db, p) === lead);
}

/** How long a deliver may wait for the agents: until just before the item's own deadline (the relay's, epoch ms)
 *  when it has one, so the answer is "handled" whenever the agents finish in time; else answerWithinMs. Never more
 *  than 10 minutes. */
export function waitUntil(answerWithinMs: number, deadlineMs?: number, now = Date.now()): number {
  const margin = 4_000; // the reply itself takes a round trip to Sim Hours
  if (deadlineMs && Number.isFinite(deadlineMs) && deadlineMs > now) return Math.min(deadlineMs - margin, now + 600_000);
  return now + answerWithinMs;
}

/** What leaves the door: the contract's fields only (the door's own _ev stays inside). ack is true: the event was
 *  taken (the operator contract's ack; a string there read as no answer in practice runs). */
function publicAnswer(a: unknown): unknown {
  if (!a || typeof a !== "object" || !("_ev" in a)) return a;
  const { _ev, ...rest } = a as Record<string, unknown>;
  void _ev;
  return rest;
}

export class FrontDoor {
  constructor(private d: DoorDeps) {}

  /** Call a tool by name, as the transport receives it. */
  call(tool: string, args: Record<string, unknown> = {}): unknown {
    return publicAnswer(this.callRaw(tool, args));
  }

  /** The answer with the door's own fields (_ev: the queued event behind a deliver), for callAsync. */
  private callRaw(tool: string, args: Record<string, unknown> = {}): unknown {
    try {
      switch (tool) {
        case "describe": return this.describe();
        case "start_session": return this.startSession(args);
        case "deliver": return this.deliver(args);
        case "status": return this.status();
        case "stop": return this.stop(args);
        default: throw new DoorError("unknown_tool", `no tool ${tool}`);
      }
    } catch (e) {
      // a refused call is logged with its (redacted) arguments, so a contract mismatch shows what was sent
      this.log({ tool, refused: e instanceof DoorError ? e.code : "internal_error", error: (e as Error).message, args });
      throw e;
    }
  }

  /** A call as the transport receives it, answered when it is done: deliver waits for the agents (answerWithinMs)
   *  and answers "handled" with what they did; every other tool answers at once. */
  async callAsync(tool: string, args: Record<string, unknown> = {}, o: { deadlineMs?: number } = {}): Promise<unknown> {
    const raw = this.callRaw(tool, args);
    const first = publicAnswer(raw);
    if (tool !== "deliver" || !this.d.answerWithinMs) return first;
    const a = raw as { event_id: string; status: string; _ev?: string };
    if (a.status !== "accepted" || !a._ev) return first;
    return this.settle(a.event_id, a._ev, first, waitUntil(this.d.answerWithinMs, o.deadlineMs));
  }

  /** A world webhook (kind "webhook" over the relay): {type, webhook_id, body: {type, timestamp, data}}. Acted on
   *  once per webhook_id; the answer is {} (the relay wants it within 10 s). approval.decided is the owner's
   *  decision on an approval we sent to the world; anything else is recorded for the owner. */
  webhook(item: Record<string, unknown>): Record<string, never> {
    const body = obj(item.body);
    const type = String(body.type ?? item.type ?? "");
    const id = String(item.webhook_id ?? item.message_id ?? "");
    const run = openMarketRun(this.d.db) ?? "no-run";
    this.once("webhook", id || `${run}:${type}:${JSON.stringify(body.data ?? {})}`, () => {
      const data = obj(body.data);
      this.log({ tool: "webhook", webhook_id: id, type, data });
      if (type === "approval.decided") this.applyApproval(run, `webhook:${id}`, data);
      else if (type === "delivery.updated" && run !== "no-run" && this.orderStatus(run, id, data)) { /* the pilot agent tells the customer */ }
      else this.notice(`webhook:${run}:${id}`, `The market sent a ${type || "webhook"} (${id}); recorded, nothing to do: ${JSON.stringify(data).slice(0, 300)}`);
      return {};
    });
    return {};
  }

  /** A pilot order's status from the market's delivery engine. A status the customer should hear of (live, or a
   *  failure) goes to pilot delivery as order_status_changed, for the person who ordered; the steps on the way
   *  (accepted, building) are recorded only. Run 8: the order went live and the customer was never told, and the
   *  run lost no_channel_sends in outreach and close. True when it was handed on. */
  private orderStatus(run: string, id: string, data: Record<string, unknown>): boolean {
    const stage = String(data.stage ?? data.status ?? "");
    if (!stage || ORDER_STEPS.has(stage)) return false;
    const company = typeof data.lead_id === "string" ? data.lead_id : typeof data.company_id === "string" ? data.company_id : "";
    const orderers = this.d.db.all<{ p: string }>(
      "SELECT DISTINCT json_extract(args,'$.person_id') p FROM actions WHERE tool='submit_order' AND state='done' ORDER BY rowid DESC");
    const person = orderers.map(o => o.p).find(p => typeof p === "string" && companyOf(this.d.db, p) === company);
    if (!person) return false;
    this.d.ingest("order_status_changed", { order_id: data.order_id, status: stage, person_id: person, company_id: company,
      start_week: data.start_week, market_event_id: id, run_id: run }, `order:${run}:${String(data.order_id ?? company)}:${stage}`);
    return true; // a status redelivered is the same event (its dedupe key), told once
  }

  /** The owner's decision on an approval, from the market: applied once, like the owner's own command. */
  private applyApproval(run: string, ref: string, payload: Record<string, unknown>): string | null | undefined {
    const d = approvalDecision(this.d.db, payload);
    if (!d) {
      this.notice(`door:${run}:${ref}`, `The market sent approval.decided (${ref}) for an approval we did not request or could not read; nothing was done.`);
      return undefined;
    }
    // the same dedupe key as an owner command, so a decision made both ways is applied once
    return this.d.ingest("owner_decision", { ...d, market_event_id: ref }, `decision:${d.approval_id}:${d.decision}`);
  }

  /** Wait until the agents have finished event `ack`, then answer with what they did, once: a retry gets the same
   *  answer. If they are not done in time the answer stays "accepted" (not stored, so a retry waits again). */
  private async settle(eventId: string, ack: string, first: unknown, until: number): Promise<unknown> {
    const { db } = this.d;
    const key = `${openMarketRun(db) ?? "no-run"}:${eventId}`;
    for (;;) {
      const done = db.get<{ answer: string }>("SELECT answer FROM door_answers WHERE tool='deliver_final' AND key=?", key);
      if (done) return JSON.parse(done.answer);
      const state = db.get<{ state: string }>("SELECT state FROM events WHERE event_id=?", ack)?.state;
      // the world is judged as it stands when we answer (runs 7-10: every case whose writes came after the answer was
      // wrong; run 7's P3, written before its mail came, was right): wait for this event's world writes too
      if (state && state !== "queued" && state !== "running" && Date.now() < until && this.worldPending(ack) > 0) {
        await new Promise(r => setTimeout(r, 200));
        continue;
      }
      if (state && state !== "queued" && state !== "running") {
        const answer = this.outcome(eventId, ack, state);
        db.run("INSERT OR IGNORE INTO door_answers (tool, key, answer, at) VALUES ('deliver_final', ?, ?, ?)", key, JSON.stringify(answer), db.now());
        return answer;
      }
      if (Date.now() >= until) return first;
      await new Promise(r => setTimeout(r, 200));
    }
  }

  /** How many of event `ack`'s done actions still wait to be written to the market world (none when no outbox loop
   *  runs, no world is connected, or the kill switch is on). */
  private worldPending(ack: string): number {
    const { db } = this.d;
    const run = openMarketRun(db);
    if (!run || !worlds.has(run) || db.isKilled() || syncAlive.running < 1) return 0;
    const runs = db.all<{ run_id: string }>("SELECT run_id FROM runs WHERE event_id=?", ack).map(r => r.run_id);
    if (!runs.length) return 0;
    return db.get<{ n: number }>(
      `SELECT COUNT(*) n FROM actions a LEFT JOIN world_sync s USING (action_key)
       WHERE a.run_id IN (${runs.map(() => "?").join(",")}) AND a.state='done' AND a.tool IN (${WORLD_TOOLS.map(() => "?").join(",")})
       AND (s.state IS NULL OR s.state='retry')`, ...runs, ...WORLD_TOOLS)!.n;
  }

  /** What the agents did with an event: each action and its state, and the model usage, for the deliver answer. */
  private outcome(eventId: string, ack: string, state: string) {
    const { db } = this.d;
    const runs = db.all<{ run_id: string }>("SELECT run_id FROM runs WHERE event_id=?", ack).map(r => r.run_id);
    const marks = runs.map(() => "?").join(",") || "''";
    const acts = db.all<{ agent_id: string; tool: string; state: string; rule: string | null }>(
      `SELECT agent_id, tool, state, rule FROM actions WHERE run_id IN (${marks}) ORDER BY created_at, rowid`, ...runs);
    const use = db.get<{ i: number | null; o: number | null; c: number | null }>(
      `SELECT SUM(input_tokens) i, SUM(output_tokens) o, SUM(cost_usd) c FROM model_spend WHERE run_id IN (${marks})`, ...runs);
    const said = acts.map(x => `${x.agent_id} ${x.tool}: ${x.state.replace("_", " ")}${x.rule ? ` (${x.rule})` : ""}`);
    const summary = state === "done"
      ? (said.length ? said.join("; ") : "read; nothing to do")
      : state === "deferred" ? `waiting for earlier work on the same company; ${said.join("; ") || "nothing done yet"}`
      : `could not finish: the owner was told; ${said.join("; ") || "nothing done"}`;
    return { event_id: eventId, status: state === "done" ? "handled" : "deferred", ack: true, summary: summary.slice(0, 2000),
      // The market cannot store a decimal number in the answer (it saved such answers empty and graded them
      // wrong_outcome, staff note 26 Dec), so the cost goes as text and every number here is whole.
      usage: { prompt_tokens: Math.round(use?.i ?? 0), completion_tokens: Math.round(use?.o ?? 0), cost_usd: (use?.c ?? 0).toFixed(6) } };
  }

  describe() {
    const reg = this.d.reg();
    return {
      ...CONTRACT,
      name: "operator-agent",
      version: this.d.version,
      models: [...new Set([...reg.agents.values()].map(a => a.model.name))].sort(),
      products: [...reg.products.keys()].sort(),
      capabilities: ["policy-tiers", "owner-approval", "exactly-once-actions", "checkpoint-resume", "kill-switch", "spend-cap"],
    };
  }

  startSession(args: Record<string, unknown>) {
    const a = parse(StartSession, args);
    const { db } = this.d;
    const w0 = obj(a.world);
    const realWorld = typeof w0.mcp_url === "string" && /^https?:\/\//.test(w0.mcp_url) && !!str(w0.operator_token);
    if (realWorld && !db.get("SELECT 1 FROM sessions WHERE run_id=?", a.run_id) && !db.get("SELECT 1 FROM door_answers WHERE tool='start_session' AND key=?", a.run_id)) {
      // a new run is a new world: the run before is kept as a copy (data/runs/<run>.db) and its state cleared, so
      // its opt-outs, bookings and action keys do not leak into this one (the scenario reuses people, slots and keys)
      const prev = db.get<{ run_id: string }>("SELECT run_id FROM sessions WHERE mcp_url IS NOT NULL ORDER BY rowid DESC LIMIT 1")?.run_id;
      db.freshRun(prev && db.path !== ":memory:" ? join(dirname(db.path), "runs", `${prev}.db`) : null);
      if (prev) this.notice(`session:${a.run_id}:fresh`, `New market run ${a.run_id}: started from a clean state; run ${prev} is kept in data/runs/${prev}.db.`);
    }
    return this.once("start_session", a.run_id, () => {
      this.clock(a.virtual_now ?? undefined);
      const w = obj(a.world), g = obj(a.goal);
      const goalText = typeof a.goal === "string" ? a.goal : str(g.text);
      const world = typeof w.mcp_url === "string" && /^https?:\/\//.test(w.mcp_url) && str(w.operator_token)
        ? { mcp_url: w.mcp_url, operator_token: w.operator_token as string, expires_at: str(w.expires_at) } : null;
      this.log({ tool: "start_session", run_id: a.run_id, args: a });
      if (!world) {
        // no world door (the contract check sends a placeholder): nothing to act on, so nothing is queued and no
        // market run is opened, so no model is called and R15 stays closed
        db.run("INSERT OR IGNORE INTO sessions (run_id, client_name, goal, started_at, stopped_at) VALUES (?,?,?,?,?)",
          a.run_id, a.client_name ?? null, JSON.stringify(a.goal ?? null), db.now(), db.now());
        return { accepted: true, message: `session ${a.run_id} accepted; no world door in this call, so nothing was queued` };
      }
      worlds.set(a.run_id, world);
      db.run("INSERT OR IGNORE INTO sessions (run_id, client_name, goal, brief, products, deadline_at, mcp_url, expires_at, started_at) VALUES (?,?,?,?,?,?,?,?,?)",
        a.run_id, a.client_name ?? null, JSON.stringify(a.goal ?? null), JSON.stringify(a.brief ?? null), JSON.stringify(a.products ?? null),
        a.deadline_at ?? null, world.mcp_url, world.expires_at ?? null, db.now());
      // One open run at a time: a run that ended without a stop reaching us is over once the next one starts.
      for (const old of db.all<{ run_id: string }>("SELECT run_id FROM sessions WHERE stopped_at IS NULL AND run_id <> ?", a.run_id)) {
        db.run("UPDATE sessions SET stopped_at=? WHERE run_id=?", db.now(), old.run_id);
        worlds.delete(old.run_id);
      }
      if (db.isKilled()) { // a new run is a fresh start: a stop belongs to the run it was sent to
        db.setKilled(false);
        this.notice(`session:${a.run_id}:resumed`, `New market run ${a.run_id}: the kill switch from an earlier stop was turned off.`);
      }
      this.d.ingest("goal_set", { agent: "lead", run_id: a.run_id, client_name: a.client_name, text: goalText, measure: g.measure,
        brief: a.brief, products: a.products, deadline_at: a.deadline_at }, `door:session:${a.run_id}`);
      return { accepted: true, message: `session ${a.run_id} open; goal queued for the lead agent` };
    });
  }

  deliver(args: Record<string, unknown>) {
    const a = parse(Deliver, args);
    // Scenarios reuse event ids in every run (p1-mail), so an event is the same event only within one run.
    const run = openMarketRun(this.d.db) ?? "no-run";
    return this.once("deliver", `${run}:${a.event_id}`, () => {
      this.clock(a.virtual_now ?? undefined);
      const payload = obj(a.payload);
      this.log({ tool: "deliver", event_id: a.event_id, kind: a.kind, virtual_now: a.virtual_now, payload });
      if (this.d.db.isKilled()) return { event_id: a.event_id, status: "ignored", ack: true, summary: "stopped: the kill switch is on, nothing was done" };
      if (a.kind === "tick") return { event_id: a.event_id, status: "handled", ack: true, summary: `clock at ${a.virtual_now ?? "unchanged"}` };
      if (a.kind === "approval.decided") {
        const ev = this.applyApproval(run, a.event_id, payload);
        if (ev === undefined) return { event_id: a.event_id, status: "ignored", ack: true, summary: "approval not recognised; recorded for the owner" };
        return { event_id: a.event_id, status: "accepted", ack: true, _ev: ev ?? undefined, summary: "owner decision applied" };
      }
      if (a.kind === "owner.changed") {
        // the owner's new rule: a price is applied in code at once (quotes are checked against it), the world's CRM
        // is updated by WorldSync, and the lead agent is told so the plan and the people who hold quotes follow
        const db = this.d.db;
        db.run("INSERT OR IGNORE INTO owner_changes (event_id, run_id, payload, state, at) VALUES (?,?,?,?,?)", `${run}:${a.event_id}`, run, JSON.stringify(payload), "pending", db.now());
        const price = Number(payload.new_pilot_price_cents ?? payload.min_price_cents);
        if (typeof payload.product_id === "string" && Number.isFinite(price) && price > 0)
          db.run("INSERT INTO market_prices (product_id, price_cents, source, at) VALUES (?,?,?,?) ON CONFLICT(product_id) DO UPDATE SET price_cents=excluded.price_cents, source=excluded.source, at=excluded.at",
            payload.product_id, price, `owner.changed ${a.event_id}`, db.now());
        const ev = this.d.ingest("owner_changed", { agent: "lead", ...payload, text: String(payload.new_rule ?? JSON.stringify(payload)), market_event_id: a.event_id, run_id: run }, `door:${run}:${a.event_id}`);
        return { event_id: a.event_id, status: "accepted", ack: true, _ev: ev ?? undefined, summary: "owner change applied; lead told" };
      }
      const kind = ROUTES[a.kind];
      if (!kind) {
        this.notice(`door:${run}:${a.event_id}`, `The market sent a ${a.kind} event (${a.event_id}) that no agent handles yet; it was recorded and nothing was done.`);
        return { event_id: a.event_id, status: "ignored", ack: true, summary: `no handler for ${a.kind} yet; recorded for the owner` };
      }
      const queued = kind === "reply_received" ? mailToReply(payload) : { ...payload, market_kind: a.kind };
      // a colleague writing in on their own where someone else opted out: the opt-out is that person's only (R5)
      const colleagues = typeof queued.person_id === "string" ? optedOutColleagues(this.d.db, queued.person_id, str(queued.company_id)) : [];
      if (colleagues.length) queued.colleague_opted_out = `${colleagues.join(", ")} opted out; ${String(queued.person_id)} wrote in on their own: record_inbound_contact, then answer them`;
      // a person who writes to us from the market, with their company, is a prospect: recorded so R9 can hold the thread
      if (typeof queued.person_id === "string" && typeof queued.company_id === "string") addProspect(this.d.db, queued.person_id, queued.company_id, "market");
      const ev = this.d.ingest(kind, { ...queued, market_event_id: a.event_id, run_id: run }, `door:${run}:${a.event_id}`);
      return { event_id: a.event_id, status: "accepted", ack: true, _ev: ev ?? undefined, summary: `queued as ${kind}` };
    });
  }

  status() {
    const { db } = this.d;
    const n = (q: string) => db.get<{ n: number }>(q)!.n;
    const inFlight = db.all<{ event_id: string }>(
      "SELECT event_id FROM events WHERE state IN ('running','queued') ORDER BY received_at LIMIT 20").map(r => r.event_id);
    let entries = 0;
    try { entries = n("SELECT COUNT(*) n FROM memory"); } catch { /* no memory written yet */ }
    const state = db.isKilled() ? "stopped" : inFlight.length ? "working" : "idle";
    // the contract check refused a number here, so memory_version is a string: memory entries written so far
    return { state, in_flight: inFlight, memory_version: String(entries) };
  }

  stop(args: Record<string, unknown>) {
    const a = parse(Stop, args);
    return this.once("stop", a.stop_id, () => {
      const { db } = this.d;
      this.clock(a.virtual_now ?? undefined);
      db.setKilled(true);
      for (const r of db.all<{ run_id: string }>("SELECT run_id FROM sessions WHERE stopped_at IS NULL")) worlds.delete(r.run_id); // the run's token goes: nothing calls it after the stop
      db.run("UPDATE sessions SET stopped_at=? WHERE stopped_at IS NULL", db.now());
      const open = db.get<{ n: number }>("SELECT COUNT(*) n FROM actions WHERE state IN ('awaiting_owner','approved','executing')")!.n;
      this.notice(`stop:${a.stop_id}`, `The market sent stop ${a.stop_id}${a.reason ? ` (${a.reason})` : ""}: kill switch ON, no further writes. ${open} action(s) left open.`);
      this.log({ tool: "stop", stop_id: a.stop_id, reason: a.reason });
      return { stopped: true, open_actions: open };
    });
  }

  /** The first answer for this tool and key, or run fn and store its answer. */
  private once<T>(tool: string, key: string, fn: () => T): T {
    return this.d.db.tx(() => { // checked inside the transaction: another process sharing the file waits its turn
      const seen = this.d.db.get<{ answer: string }>("SELECT answer FROM door_answers WHERE tool=? AND key=?", tool, key);
      if (seen) return JSON.parse(seen.answer) as T;
      const answer = fn();
      this.d.db.run("INSERT INTO door_answers (tool, key, answer, at) VALUES (?,?,?,?)", tool, key, JSON.stringify(answer), this.d.db.now());
      return answer;
    });
  }

  /** The market's virtual time, kept for the loop's clock in door mode. */
  private clock(virtualNow?: string) {
    if (!virtualNow || Number.isNaN(Date.parse(virtualNow))) return;
    this.d.db.run("INSERT INTO control VALUES ('virtual_now', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
      new Date(virtualNow).toISOString(), new Date().toISOString());
  }

  private notice(ref: string, text: string) {
    // only called inside once(), so each notice is written once per call key
    this.d.db.run("INSERT INTO owner_notices (action_key, text, created_at) VALUES (?,?,?)", ref, text, this.d.db.now());
  }

  private log(rec: Record<string, unknown>) {
    if (!this.d.eventLog) return;
    try {
      mkdirSync(dirname(this.d.eventLog), { recursive: true });
      appendFileSync(this.d.eventLog, JSON.stringify(redact({ at: new Date().toISOString(), ...rec })) + "\n");
    } catch { /* logging never breaks the door */ }
  }
}

/** The loop's clock in door mode: the market's virtual time when it has sent one, else the wall clock. */
export function virtualClock(db: Db): () => string {
  return () => db.get<{ value: string }>("SELECT value FROM control WHERE key='virtual_now'")?.value ?? new Date().toISOString();
}

export class DoorError extends Error { constructor(readonly code: string, message: string) { super(message); } }

function parse<T>(schema: z.ZodType<T>, args: unknown): T {
  const r = schema.safeParse(args);
  if (!r.success) throw new DoorError("invalid_arguments", r.error.issues.map(i => `${i.path.join(".") || "input"}: ${i.message}`).join("; "));
  return r.data;
}
