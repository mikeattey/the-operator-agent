// The executor: one loop runs every agent. For each event it finds the agents the event triggers, builds each
// agent's context from its recipe, asks its model for actions, runs every action through the policy check, and
// performs it through the action log so it happens exactly once. It checkpoints after every step, so a crashed
// run resumes where it stopped without calling the model again or repeating an effect.
import { createHash, randomUUID } from "node:crypto";
import type { Db } from "./db.js";
import { buildContext, instructionSignals, type BuiltContext, type Event, type Provider } from "./context.js";
import type { Model, ModelResult, ProposedAction } from "./model.js";
import { defaultProviders } from "./providers.js";
import { Memory } from "./memory.js";
import { companyOf, CONTACTS_PERSON, decide, heldQuote, openMarketRun } from "./policy.js";
import { isProspect, matchSlot } from "./market.js";
import type { Registry } from "./registry/load.js";
import type { Agent } from "./registry/schemas.js";
import { TOOLS, type ToolImpl } from "./tools.js";
import { hasRoom, recordSpend, spendBlock, type Blocked } from "./spend.js";
import type { Tracer } from "./trace.js";
import { buildTurnGraph, resumeTurn, runTurn, type TurnGraph } from "./graph.js";

export class KilledError extends Error { constructor() { super("kill switch is on"); } }
/** R12: a model call would pass a spend cap. The event waits (deferred) until the cap has room. */
class DeferredError extends Error { constructor(readonly blocked: Blocked) { super(blocked.text); } }
/** Thrown by fault injection to simulate the process dying at a chosen point. */
export class CrashError extends Error {}

/** A turn's durable record in its `runs` row: the model output once received, and the index of the next action. */
export interface Checkpoint { model_output: ModelResult | null; next: number }
/** What every trace record of a turn carries. */
export type TurnBase = { event_id: string; trigger: string; run_id: string; agent: string; agent_version: number };
export interface Turn { runId: string; cp: Checkpoint; base: TurnBase }
/** The outcome of checking one proposed action (turnCheck). */
export interface Checked { route: "perform" | "refused" | "wait" | "skip"; key: string; notify: string | null }
interface RunRow { run_id: string; event_id: string; agent_id: string; state: string; checkpoint: string }
interface ActionRow { action_key: string; run_id: string; agent_id: string; tool: string; args: string; state: string; tier: string; result: string | null }

export interface ExecutorOptions {
  db: Db;
  /** The registry, or a function that returns it as it is now (registrySource), so owner edits hold without a restart. */
  reg: Registry | (() => Registry);
  model: Model;
  tracer: Tracer;
  providers?: Partial<Record<string, Provider>>;
  tools?: Record<string, ToolImpl>;
  /** Fault injection for tests and the sales-week chaos runs. */
  faults?: { crashAfterEffect?: string; crashAfterModel?: boolean };
  /** How many lanes (companies) run at once. Default 1: one event at a time, in queue order. */
  concurrency?: number;
  /** In a market run, how long a prospect's event waits for the world to be read (world_ready: people, slots, the
   *  Owner Brief) before an agent sees it. Default 0: no wait. */
  worldWaitMs?: number;
  /** How one agent turn runs: "loop" (the executor's own loop, the default) or "langgraph" (the same steps as a
   *  LangGraph.js graph, src/graph.ts). Default: OPERATOR_ENGINE, else "loop". */
  engine?: Engine;
}

export type Engine = "loop" | "langgraph";
export const engineFromEnv = (v = process.env.OPERATOR_ENGINE): Engine => v === "langgraph" ? "langgraph" : "loop";

/** Events that need the market world read before an agent can act on them well. */
const NEEDS_WORLD = new Set(["reply_received", "owner_changed", "order_status_changed", "delegated"]);

/** Events that carry a prospect's own words. */
const FROM_PROSPECTS = new Set(["reply_received"]);
/** Actions that answer a person or settle their request: a turn on a person's message needs one of them. */
const OUTWARD = new Set(["send_message", "book_call", "quote_price", "submit_order", "record_opt_out", "hand_to_owner", "request_discount", "notify_customer"]);

/** The thread of a company whose pilot is running is held by the pilot, marked by this prefix on its "via". */
const PILOT = "pilot";

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
/** One run per event and agent: the same id in both engines (LangGraph's thread_id is this run_id). */
export const runIdOf = (eventId: string, agentId: string) => `run-${hash(`${eventId}|${agentId}`)}`;

export class Executor {
  private db: Db; private source: () => Registry; private lastReg: Registry | undefined; private model: Model; private tracer: Tracer;
  private providers: Partial<Record<string, Provider>>; private tools: Record<string, ToolImpl>;
  readonly memory: Memory;
  faults: NonNullable<ExecutorOptions["faults"]>;
  concurrency: number;

  constructor(o: ExecutorOptions) {
    this.db = o.db; const r = o.reg; this.source = typeof r === "function" ? r : () => r; this.model = o.model; this.tracer = o.tracer;
    this.memory = new Memory(o.db);
    // context from memory by default; a provider passed in overrides it
    const mem = this.memory;
    this.providers = {
      prospect_file: ({ event }) => typeof event.payload.person_id === "string"
        ? mem.prospectFile(event.payload.person_id, typeof event.payload.company_id === "string" ? event.payload.company_id : undefined)
        : "(no prospect named in this event)",
      ...defaultProviders(o.db, mem, () => this.reg),
      ...(o.providers ?? {}),
    };
    this.tools = o.tools ?? TOOLS; this.faults = o.faults ?? {}; this.concurrency = Math.max(1, o.concurrency ?? 1);
    this.worldWaitMs = o.worldWaitMs ?? 0;
    this.engine = o.engine ?? engineFromEnv();
    if (this.engine === "langgraph") this.graphCache = buildTurnGraph(this, this.db); // compiled once, before any event
  }
  readonly engine: Engine;
  private graphCache: TurnGraph | undefined;
  private get graph(): TurnGraph { return this.graphCache ??= buildTurnGraph(this, this.db); }
  private worldWaitMs: number;
  private firstSeen = new Map<string, number>();

  /** Whether an event must wait for the market world to be read: a prospect's message that arrives before the
   *  people, the open slots and the Owner Brief are known (run 7: P1 was handed off for "no slots, no price"). */
  private waitsForWorld(eventId: string, kind: string): boolean {
    if (!this.worldWaitMs || !NEEDS_WORLD.has(kind)) return false;
    const run = openMarketRun(this.db);
    if (!run || this.db.get("SELECT 1 FROM events WHERE kind='world_ready' AND json_extract(payload,'$.run_id')=?", run)) return false;
    const first = this.firstSeen.get(eventId) ?? Date.now();
    this.firstSeen.set(eventId, first);
    return Date.now() - first < this.worldWaitMs;
  }

  /** The registry as it is now. Every policy check reads through here, so a price the owner just changed is the
   *  price checked. A change is written to the trace. */
  private get reg(): Registry {
    const r = this.source();
    if (this.lastReg && r !== this.lastReg) this.tracer.write({ ts: this.db.now(), step: "control", reason: "registry changed on disk; reloaded" });
    this.lastReg = r;
    return r;
  }

  /** Accept an event. A repeated dedupe key is dropped: returns null. */
  ingest(kind: string, payload: Record<string, unknown>, dedupeKey: string): string | null {
    const id = `ev-${randomUUID().slice(0, 8)}`;
    const now = this.db.now();
    const r = this.db.run("INSERT OR IGNORE INTO events (event_id, kind, payload, dedupe_key, received_at, updated_at) VALUES (?,?,?,?,?,?)",
      id, kind, JSON.stringify(payload), dedupeKey, now, now);
    if (r.changes === 0) { this.tracer.write({ ts: now, step: "event", trigger: kind, reason: `duplicate event dropped (${dedupeKey})` }); return null; }
    this.tracer.write({ ts: now, step: "event", event_id: id, trigger: kind, reason: `received (${dedupeKey})` });
    return id;
  }

  /** The owner's decision on an approval arrives as an event like any other. "honour" answers a quote put to the
   *  owner because the person already holds one at an old price: that old price is kept for that person. */
  ownerDecision(approvalId: string, decision: "approved" | "rejected" | "honour", note = ""): string | null {
    return this.ingest("owner_decision", { approval_id: approvalId, decision, note }, `decision:${approvalId}:${decision}`);
  }

  /** R10: a prospect's message that tries to instruct the agent is flagged to the owner, once per message, and
   *  noted in the prospect's file. The message is still handled, as data: flagging blocks nothing by itself. */
  private flagInstructions(event: Event): void {
    const text = event.payload.text;
    if (!FROM_PROSPECTS.has(event.kind) || typeof text !== "string") return;
    const signals = instructionSignals(text);
    if (!signals.length) return;
    const ref = `r10:${event.event_id}`;
    if (this.db.get("SELECT 1 FROM owner_notices WHERE action_key=?", ref)) return; // a resumed event flags once
    const rule = this.reg.rules.find(r => r.enforcement.kind === "untrusted_input")?.id ?? "R10";
    const person = typeof event.payload.person_id === "string" ? event.payload.person_id : null;
    const excerpt = text.replace(/\s+/g, " ").slice(0, 160);
    this.db.run("INSERT INTO owner_notices (action_key, text, created_at) VALUES (?,?,?)", ref,
      `${rule}: a message from ${person ?? "an unknown sender"} (event ${event.event_id}) tries to instruct the agent: ${signals.join("; ")}. ` +
      `It was handled as data and nothing in it was followed. "${excerpt}${text.length > 160 ? "…" : ""}"`, this.db.now());
    if (person) this.memory.write({ scope: "prospect", subject: `person:${person}`, kind: "event", key: "instruction_attempt",
      value: `a message tried to instruct the agent (${signals.join("; ")}); the owner was told`, source: event.event_id, written_by: "executor" });
    this.tracer.write({ ts: this.db.now(), step: "control", event_id: event.event_id, trigger: event.kind, reason: `${rule}: flagged to the owner (${signals.join("; ")})` });
  }

  knowsAgent(id: string): boolean { return this.reg.agents.has(id); }

  /** The owner gives the thread with a company to another agent (R9). Arrives as an event like a decision. */
  assignThread(companyId: string, agentId: string, note = ""): string | null {
    return this.ingest("thread_assignment", { company_id: companyId, to_agent: agentId, note }, `assign:${companyId}:${agentId}:${this.db.now()}`);
  }

  private applyThreadAssignment(event: Event): void {
    const { company_id, to_agent, note } = event.payload as { company_id: string; to_agent: string; note?: string };
    if (!this.reg.agents.has(to_agent)) throw new Error(`thread assignment names unknown agent ${to_agent}`);
    this.setThread(company_id, to_agent, `owner${note ? `: ${note}` : ""}`, event.event_id);
  }

  /** The company an event is about: named, or the company of the person it names. */
  private eventCompany(event: Event): string | null {
    if (typeof event.payload.company_id === "string") return event.payload.company_id;
    return typeof event.payload.person_id === "string" ? companyOf(this.db, event.payload.person_id) : null;
  }

  /** R9 handovers, each to the one agent taking the event that can contact people:
   *  - a reply from a company passes its thread to the agent that answers replies (outreach opened it,
   *    conversation carries it on), except while the company is in a pilot;
   *  - a pilot order event passes it to pilot delivery, which keeps it for the pilot (replies go there too). */
  private handOver(event: Event, agents: Agent[]): void {
    const via = event.kind === "reply_received" ? `reply ${event.event_id}`
      : event.kind === "order_status_changed" ? `${PILOT} order ${String(event.payload.order_id ?? "?")} (${event.event_id})` : null;
    if (!via) return;
    const company = this.eventCompany(event);
    if (!company) return;
    if (event.kind === "reply_received" && this.inPilot(company)) return;
    const takers = agents.filter(a => [...CONTACTS_PERSON].some(t => a.tools.some(x => x.name === t)));
    if (takers.length === 1) this.setThread(company, takers[0].id, via, event.event_id);
  }

  private inPilot(company: string): string | null {
    const t = this.db.get<{ agent_id: string; via: string }>("SELECT agent_id, via FROM company_threads WHERE company_id=?", company);
    return t && t.via.startsWith(PILOT) ? t.agent_id : null;
  }

  private setThread(company: string, agentId: string, via: string, eventId?: string): void {
    const prev = this.db.get<{ agent_id: string }>("SELECT agent_id FROM company_threads WHERE company_id=?", company);
    if (prev?.agent_id === agentId) return;
    this.db.run("INSERT INTO company_threads VALUES (?,?,?,?) ON CONFLICT(company_id) DO UPDATE SET agent_id=excluded.agent_id, since=excluded.since, via=excluded.via",
      company, agentId, this.db.now(), via);
    this.tracer.write({ ts: this.db.now(), step: "control", event_id: eventId, agent: agentId, reason: `R9: thread with ${company} now owned by ${agentId} (was ${prev?.agent_id ?? "nobody"}; ${via})` });
  }

  /** After a restart: work that was claimed but not finished goes back on the queue. Runs resume from their checkpoint. */
  recover(): number {
    const r = this.db.run("UPDATE events SET state='queued', updated_at=? WHERE state='running'", this.db.now());
    if (r.changes) this.tracer.write({ ts: this.db.now(), step: "control", reason: `recovered ${r.changes} event(s) in flight` });
    return r.changes;
  }

  /** The lane an event runs in: its company, so one company's events run in order while different companies
   *  run side by side. An owner decision runs in the lane of the action it decides. No company: the general lane. */
  laneOf(kind: string, payload: Record<string, unknown>): string {
    let p = payload;
    if (kind === "owner_decision" && typeof payload.approval_id === "string") {
      const a = this.db.get<{ args: string }>("SELECT a.args FROM approvals p JOIN actions a USING (action_key) WHERE p.approval_id=?", payload.approval_id);
      if (a) p = JSON.parse(a.args);
    }
    if (typeof p.company_id === "string") return `company:${p.company_id}`;
    const company = typeof p.person_id === "string" ? companyOf(this.db, p.person_id) : null;
    return company ? `company:${company}` : "general";
  }

  /** R12: the event waits until its cap has room; the owner is told once a day per cap. Runs already done for this
   *  event stay done, so releasing it later repeats nothing. */
  private defer(event: Event, b: Blocked): void {
    const day = this.db.now().slice(0, 10);
    this.db.tx(() => {
      this.db.run("UPDATE events SET state='deferred', updated_at=? WHERE event_id=?", this.db.now(), event.event_id);
      this.db.run("INSERT OR REPLACE INTO deferred VALUES (?,?,?)", event.event_id, b.scope, this.db.now());
      const ref = `r12:${day}:${b.scope}`;
      if (!this.db.get("SELECT 1 FROM owner_notices WHERE action_key=?", ref))
        this.db.run("INSERT INTO owner_notices (action_key, text, created_at) VALUES (?,?,?)", ref, b.text, this.db.now());
    });
    this.tracer.write({ ts: this.db.now(), step: "control", event_id: event.event_id, trigger: event.kind, reason: `deferred: ${b.text}` });
  }

  /** Deferred events whose cap has room again (a new day, a raised cap) go back on the queue, in their old place. */
  private release(): void {
    for (const d of this.db.all<{ event_id: string; scope: string }>("SELECT event_id, scope FROM deferred ORDER BY since")) {
      if (!hasRoom(this.reg, this.db, d.scope)) continue;
      this.db.run("UPDATE events SET state='queued', updated_at=? WHERE event_id=? AND state='deferred'", this.db.now(), d.event_id);
      this.db.run("DELETE FROM deferred WHERE event_id=?", d.event_id);
      this.tracer.write({ ts: this.db.now(), step: "control", event_id: d.event_id, reason: `released: the ${d.scope} cap has room again` });
    }
  }

  /** Claim the oldest queued event whose lane is free: not busy, and with no older event still queued in it. */
  private claim(busy: ReadonlySet<string>): { event: Event; lane: string } | undefined {
    return this.db.tx(() => {
      this.release();
      const rows = this.db.all<{ event_id: string; kind: string; payload: string }>("SELECT event_id, kind, payload FROM events WHERE state='queued' ORDER BY received_at, rowid LIMIT 500");
      const blocked = new Set(busy);
      for (const row of rows) {
        const payload = JSON.parse(row.payload) as Record<string, unknown>;
        const lane = this.laneOf(row.kind, payload);
        if (blocked.has(lane)) continue; // an older event of this lane is running or still waiting
        if (this.waitsForWorld(row.event_id, row.kind)) { blocked.add(lane); continue; } // the world is not read yet
        this.db.run("UPDATE events SET state='running', attempts=attempts+1, updated_at=? WHERE event_id=?", this.db.now(), row.event_id);
        return { event: { event_id: row.event_id, kind: row.kind, payload }, lane };
      }
      return undefined;
    });
  }

  /** Process one queued event. Returns false when there is nothing to do or the kill switch is on. */
  async processNext(): Promise<boolean> {
    if (this.db.isKilled()) return false;
    const c = this.claim(new Set());
    return c ? this.process(c.event) : false;
  }

  /** Run one claimed event to the end. False when the kill switch stopped it (it goes back on the queue). */
  private async process(event: Event): Promise<boolean> {
    try {
      if (event.kind === "owner_decision") await this.applyDecision(event);
      else if (event.kind === "thread_assignment") this.applyThreadAssignment(event);
      else {
        const agents = this.agentsFor(event);
        this.handOver(event, agents);
        this.flagInstructions(event);
        for (const agent of agents) await this.runAgent(event, agent);
      }
      this.db.run("UPDATE events SET state='done', updated_at=? WHERE event_id=?", this.db.now(), event.event_id);
    } catch (e) {
      if (e instanceof KilledError) {
        this.db.run("UPDATE events SET state='queued', updated_at=? WHERE event_id=?", this.db.now(), event.event_id);
        this.tracer.write({ ts: this.db.now(), step: "control", event_id: event.event_id, reason: "kill switch: stopped before the next effect; will resume" });
        return false;
      }
      if (e instanceof DeferredError) { this.defer(event, e.blocked); return true; }
      if (e instanceof CrashError) throw e; // simulated process death: leave everything as it is
      this.db.run("UPDATE events SET state='failed', updated_at=? WHERE event_id=?", this.db.now(), event.event_id);
      this.tracer.write({ ts: this.db.now(), step: "event", event_id: event.event_id, reason: `failed: ${(e as Error).message}` });
    }
    return true;
  }

  /** Process queued events until none is left (or max), up to `concurrency` at a time, one per lane. While a
   *  model call is awaited, other lanes go on. Database steps are synchronous, so they never interleave inside a
   *  transaction. With concurrency 1 this is one event at a time, in queue order. */
  async runAll(max = 1000, stop: () => boolean = () => false): Promise<number> {
    if (this.concurrency <= 1) {
      let n = 0;
      while (n < max && !stop() && (await this.processNext())) n++;
      return n;
    }
    const running = new Map<string, Promise<void>>();
    let n = 0, stopped = false, failure: unknown;
    while (!stopped && failure === undefined) {
      const c = n < max && running.size < this.concurrency && !stop() && !this.db.isKilled() ? this.claim(new Set(running.keys())) : undefined;
      if (c) {
        n++;
        running.set(c.lane, this.process(c.event)
          .then(ok => { if (!ok) stopped = true; }, e => { failure ??= e; })
          .finally(() => running.delete(c.lane)));
        continue;
      }
      if (!running.size) break;
      await Promise.race(running.values());
    }
    await Promise.all(running.values());
    if (failure !== undefined) throw failure;
    return n;
  }

  private agentsFor(event: Event): Agent[] {
    // during a pilot the agent running it answers the customer: their replies go to it, whoever they were sent to
    if (event.kind === "reply_received") {
      const company = this.eventCompany(event);
      if (company && this.db.get("SELECT 1 FROM company_threads WHERE company_id=? AND agent_id='owner'", company)) {
        const ref = `owner-thread:${event.event_id}`;
        if (!this.db.get("SELECT 1 FROM owner_notices WHERE action_key=?", ref))
          this.db.run("INSERT INTO owner_notices (action_key, text, created_at) VALUES (?,?,?)", ref,
            `A reply from ${String(event.payload.person_id)} (${company}) is yours: the thread was handed to you. "${String(event.payload.text ?? "").replace(/\s+/g, " ").slice(0, 200)}"`, this.db.now());
        this.tracer.write({ ts: this.db.now(), step: "control", event_id: event.event_id, reason: `reply from ${company} goes to the owner, who holds the thread` });
        return [];
      }
      const pilot = company ? this.inPilot(company) : null;
      const agent = pilot ? this.reg.agents.get(pilot) : undefined;
      if (agent) {
        if (event.payload.agent !== agent.id) this.tracer.write({ ts: this.db.now(), step: "control", event_id: event.event_id, agent: agent.id, reason: `reply routed to ${agent.id}: ${company} is in a pilot` });
        return [agent];
      }
    }
    const target = event.payload.agent;
    if (typeof target === "string") {
      const a = this.reg.agents.get(target);
      if (!a) throw new Error(`event names unknown agent ${target}`);
      return [a];
    }
    return [...this.reg.agents.values()].filter(a => a.triggers.some(t => "event" in t && t.event === event.kind));
  }

  private saveRun(runId: string, state: string, cp: Checkpoint): void {
    this.db.run("UPDATE runs SET state=?, checkpoint=?, updated_at=? WHERE run_id=?", state, JSON.stringify(cp), this.db.now(), runId);
  }

  private async runAgent(event: Event, agent: Agent): Promise<void> {
    if (this.engine === "langgraph") return runTurn(this.graph, event, agent.id, runIdOf(event.event_id, agent.id));
    const turn = this.turnStart(event, agent);
    if (!turn) return; // done, or waiting for the owner: the decision event resumes it
    const { runId, cp, base } = turn;
    if (!cp.model_output) {
      this.turnSpendCheck(event, agent);
      const ctx = this.turnContext(event, agent, base);
      let r = await this.turnModel(event, agent, runId, cp, base, ctx, false);
      if (r.nudge) r = await this.turnModel(event, agent, runId, cp, base, this.withNudge(event, agent, ctx), true);
    }
    const actions = cp.model_output!.actions;
    while (cp.next < actions.length) {
      const outcome = await this.handleProposed(runId, agent, actions[cp.next], cp.next, base);
      cp.next++;
      if (outcome === "wait") { this.saveRun(runId, "waiting_owner", cp); return; }
      this.saveRun(runId, "running", cp);
    }
    this.saveRun(runId, "done", cp);
  }

  // ---- the steps of one agent turn, shared by both engines (the loop above, and the LangGraph graph in graph.ts) ----

  /** The run for this event and agent, created on first sight. Undefined when it is not running (done, or waiting for
   *  the owner). The `runs` row is the durable record of the turn: the model output (saved with its cost) and the
   *  index of the next action. */
  turnStart(event: Event, agent: Agent): Turn | undefined {
    const runId = runIdOf(event.event_id, agent.id);
    let row = this.db.get<RunRow>("SELECT * FROM runs WHERE run_id=?", runId);
    if (!row) {
      const now = this.db.now();
      this.db.run("INSERT INTO runs VALUES (?,?,?,?,?,?,?,?)", runId, event.event_id, agent.id, agent.version, "running",
        JSON.stringify({ model_output: null, next: 0 } satisfies Checkpoint), now, now);
      row = this.db.get<RunRow>("SELECT * FROM runs WHERE run_id=?", runId)!;
    }
    if (row.state !== "running") return undefined;
    return { runId, cp: JSON.parse(row.checkpoint) as Checkpoint,
      base: { event_id: event.event_id, trigger: event.kind, run_id: runId, agent: agent.id, agent_version: agent.version } };
  }

  /** R12 before any spend: a turn that would pass a cap throws, and its event is deferred until there is room. */
  turnSpendCheck(event: Event, agent: Agent): void {
    const blocked = spendBlock(this.reg, this.db, agent, event.kind);
    if (blocked) throw new DeferredError(blocked);
  }

  /** The agent's context, built from its recipe. */
  turnContext(event: Event, agent: Agent, base: TurnBase): BuiltContext {
    const ctx = buildContext(agent, event, this.providers);
    this.tracer.write({ ts: this.db.now(), step: "context", ...base, context: this.tracer.context(ctx) });
    return ctx;
  }

  /** One model call. Returns nudge=true (cost recorded, output not kept) when a person's message got no outward
   *  action and this is not already the retry; otherwise keeps the output as the turn's checkpoint, in one
   *  transaction with its cost, so a resume replays it instead of calling the model again. */
  async turnModel(event: Event, agent: Agent, runId: string, cp: Checkpoint, base: TurnBase, ctx: BuiltContext, retried: boolean): Promise<{ out: ModelResult; nudge: boolean }> {
    const out = await this.model.propose(agent, ctx);
    const usage = { name: out.usage.model, input_tokens: out.usage.input_tokens, output_tokens: out.usage.output_tokens, cost_usd: out.usage.cost_usd };
    const modelText = (out.text ?? "").replace(/\s+/g, " ").slice(0, 600) || "(none)";
    if (!retried && this.needsNudge(event, agent, out)) {
      // a person's message always needs something (at least a reply, or an opt-out): no action at all is a slip
      // (graded run 1, MW-12: "Elena is ready to order" got nothing), and so is only a question or a note (practice
      // run 01a2b2c5: "ready to book and order" got a question to the owner, then, once answered, only a note).
      this.tracer.write({ ts: this.db.now(), step: "model", ...base, model: usage, reason: `0 action(s) proposed (finish ${out.finish ?? "?"}); asking once more. Model text: ${modelText}` });
      recordSpend(this.db, { run_id: runId, agent_id: agent.id }, out.usage);
      return { out, nudge: true };
    }
    cp.model_output = out;
    this.db.tx(() => { // the cost and the checkpoint together: a crash never loses what a call cost
      recordSpend(this.db, { run_id: runId, agent_id: agent.id }, out.usage);
      this.saveRun(runId, "running", cp); // from here a resume replays these actions instead of calling the model again
    });
    this.tracer.write({ ts: this.db.now(), step: "model", ...base, model: usage, reason: `${out.actions.length} action(s) proposed${out.actions.length ? "" : ` (finish ${out.finish ?? "?"}). Model text: ${modelText}`}` });
    if (this.faults.crashAfterModel) throw new CrashError("crash after model");
    return { out, nudge: false };
  }

  /** In a market run, a prospect's message needs a reply (only a question or a note is not one) and the owner's team's
   *  needs at least one action (MW-19: Jordan's "check the approvals" rightly got no email); the conversation agent's
   *  own question, once answered, needs it to finish what the person asked. */
  private needsNudge(event: Event, agent: Agent, out: ModelResult): boolean {
    if (!openMarketRun(this.db)) return false;
    const outward = out.actions.some(a => OUTWARD.has(a.tool));
    const sender = typeof event.payload.person_id === "string" ? event.payload.person_id : "";
    const unanswered = event.kind === "reply_received" && (sender && isProspect(this.db, sender) ? !outward : !out.actions.length);
    return unanswered || (this.isOwnAnswer(event, agent) && !outward);
  }

  private isOwnAnswer(event: Event, agent: Agent): boolean {
    return event.kind === "person_answered" && event.payload.agent === agent.id && agent.id === "conversation";
  }

  /** The context for the retry: the same, plus a note saying what the person's message still needs. */
  withNudge(event: Event, agent: Agent, ctx: BuiltContext): BuiltContext {
    const nudge = { source: "retry_note", form: "text", tokens: 80, truncated: false,
      text: this.isOwnAnswer(event, agent)
        ? "The answer you asked for is in (above). Now finish what the person's own message asked for, in this turn: a reply on their channel (send_message), book_call if they asked for a call, submit_order if they (or their signer) are ready to order, or hand_to_owner if the rules say so. Propose the actions now."
        : "Your last answer proposed no reply to this person. A message from a person always needs one in this turn: a reply on their channel (send_message, or book_call, quote_price or submit_order with a body), or record_opt_out for an opt-out. Do not hold it for a question: act on what the brief, the rules and market_facts already say. If they ask for a call, book_call; if they say they (or their signer) are ready to order, submit_order. Propose the actions now." };
    return { ...ctx, sections: [...ctx.sections, nudge], total_tokens: ctx.total_tokens + 80 };
  }

  /** Save where the turn stands in its `runs` row. */
  turnSave(runId: string, state: "running" | "waiting_owner" | "done", cp: Checkpoint): void { this.saveRun(runId, state, cp); }

  /** The turn's record as it is now in the database (the graph engine reads it at each node, so a replayed node sees
   *  what an earlier attempt already saved). */
  turnLoad(runId: string): Checkpoint {
    return JSON.parse(this.db.get<RunRow>("SELECT * FROM runs WHERE run_id=?", runId)!.checkpoint) as Checkpoint;
  }

  /** An agent from the registry as it is now. */
  agentById(id: string): Agent {
    const a = this.reg.agents.get(id);
    if (!a) throw new Error(`unknown agent ${id}`);
    return a;
  }

  /** An action that needs a person_id and names none, taken while answering a person's message, is about that person
   *  (run 9: hand_to_owner for P3's air-gap mail came without person_id, failed, and was done two days late). */
  private withReplyPerson(runId: string, pa: ProposedAction): ProposedAction {
    if (typeof pa.args.person_id === "string" && pa.args.person_id) return pa;
    const required = (this.tools[pa.tool]?.params as { required?: string[] } | undefined)?.required ?? [];
    if (!required.includes("person_id")) return pa;
    const ev = this.db.get<{ kind: string; payload: string }>("SELECT e.kind, e.payload FROM runs r JOIN events e ON e.event_id=r.event_id WHERE r.run_id=?", runId);
    if (ev?.kind !== "reply_received") return pa;
    const person = (JSON.parse(ev.payload) as { person_id?: unknown }).person_id;
    return typeof person === "string" && person ? { ...pa, args: { ...pa.args, person_id: person } } : pa;
  }

  /** A book_call slot written a little differently from the world's list (p-d3-1000 for d3-1000) is the listed one. */
  private withListedSlot(pa: ProposedAction): ProposedAction {
    if (pa.tool !== "book_call" || typeof pa.args.slot !== "string" || !openMarketRun(this.db)) return pa;
    const listed = matchSlot(this.db, pa.args.slot);
    return listed && listed !== pa.args.slot ? { ...pa, args: { ...pa.args, slot: listed }, reason: `${pa.reason} [slot ${pa.args.slot} is the listed ${listed}]` } : pa;
  }

  /** One proposed action: check it, then perform it if the check let it through. */
  private async handleProposed(runId: string, agent: Agent, pa: ProposedAction, index: number, base: Record<string, unknown>): Promise<"continue" | "wait"> {
    const c = this.turnCheck(runId, agent, pa, index, base);
    if (c.route === "perform") this.turnPerform(c);
    return c.route === "wait" ? "wait" : "continue";
  }

  /** The policy check for one proposed action, recorded in the action log before anything happens. Routes:
   *  perform (allowed now, or an earlier attempt to finish), refused, wait (held for the owner: the approval row is
   *  written here), skip (already in the log). Safe to run twice: a second run finds the key and skips or finishes. */
  turnCheck(runId: string, agent: Agent, pa: ProposedAction, index: number, base: Record<string, unknown>): Checked {
    const impl = this.tools[pa.tool];
    pa = this.withListedSlot(this.withReplyPerson(runId, pa));
    let key: string;
    try { key = impl ? impl.key(pa.args, this.toolCtx(runId, agent.id)) : `${runId}:${index}:${pa.tool}`; }
    catch (e) { key = `${runId}:${index}:${pa.tool}:bad-args`; pa = { ...pa, reason: `${pa.reason} [${(e as Error).message}]` }; }

    const existing = this.db.get<ActionRow>("SELECT * FROM actions WHERE action_key=?", key);
    // A refusal at proposal time is not final: the facts that decided it can change (research adds the person, the
    // owner moves a thread, an offer is approved). Proposed again, it is checked again. Not retried: anything the
    // owner decided (approved, rejected, or refused when it was rechecked after approval), done, or in flight.
    const retry = existing?.state === "refused" && !this.db.get("SELECT 1 FROM approvals WHERE action_key=?", key);
    if (existing && !retry) {
      if (existing.state === "executing" || existing.state === "approved") // crashed before or during the effect: finish it (the service dedupes on the key)
        return { route: "perform", key, notify: null };
      this.tracer.write({ ts: this.db.now(), step: "action", ...base, action: { tool: pa.tool, key, tier: existing.tier, state: `skipped:${existing.state}`, rule: null }, reason: "this effect is already in the action log" });
      return { route: existing.state === "awaiting_owner" && existing.run_id === runId ? "wait" : "skip", key, notify: null };
    }

    // policy first, so a refusal names the rule that decided it; a tool with no implementation can then only be refused
    let d = decide(this.reg, this.db, agent.id, pa.tool, pa.args);
    if (!impl && d.tier !== "never") d = { tier: "never", rule: null, reason: `${pa.tool} has no implementation yet` };
    const now = this.db.now();
    const insert = (state: string) => {
      if (retry) this.db.run("UPDATE actions SET run_id=?, agent_id=?, args=?, tier=?, rule=?, reason=?, state=?, updated_at=? WHERE action_key=?",
        runId, agent.id, JSON.stringify(pa.args), d.tier, d.rule, `${pa.reason} | policy: ${d.reason} | checked again after a refusal`, state, now, key);
      else this.db.run("INSERT INTO actions VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        key, runId, agent.id, pa.tool, JSON.stringify(pa.args), d.tier, d.rule, `${pa.reason} | policy: ${d.reason}`, state, null, now, now);
      // R9: the first contact the policy lets through claims the company's thread for this agent, before any
      // effect or approval, so a second agent proposing at the same time is refused instead of both waiting
      const person = typeof pa.args.person_id === "string" ? pa.args.person_id : null;
      const company = person && state !== "refused" && CONTACTS_PERSON.has(pa.tool) ? companyOf(this.db, person) : null;
      if (company && !this.db.get("SELECT 1 FROM company_threads WHERE company_id=?", company)) this.setThread(company, agent.id, `first contact ${key}`, String(base.event_id ?? ""));
    };
    const trace = (state: string) => this.tracer.write({ ts: this.db.now(), step: "action", ...base, action: { tool: pa.tool, key, tier: d.tier, state, rule: d.rule }, reason: `${pa.reason} | policy: ${d.reason}${retry ? " | checked again after a refusal" : ""}` });

    if (d.tier === "never") { insert("refused"); trace("refused"); return { route: "refused", key, notify: null }; }
    if (d.tier === "await_owner") {
      const approvalId = `ap-${hash(key)}`;
      this.db.tx(() => {
        insert("awaiting_owner");
        const summary = impl?.summary?.(pa.args) ?? `${pa.tool} ${JSON.stringify(pa.args)}`;
        // a held quote is the owner's call: the request shows both prices and when the old one was sent
        this.db.run("INSERT INTO approvals VALUES (?,?,?,?,?,?,?,?)", approvalId, key, runId, "pending", d.code === "quote_held" ? `${summary}\n${d.reason}` : summary, null, now, null);
      });
      trace("awaiting_owner");
      return { route: "wait", key, notify: null };
    }
    insert("approved");
    trace(d.tier === "act_notify" ? "act_notify" : "act");
    return { route: "perform", key, notify: d.tier === "act_notify" ? `${agent.id} did ${pa.tool}: ${pa.reason}` : null };
  }

  /** Perform a checked action (exactly once, on its key) and tell the owner when its tier says so. */
  turnPerform(c: Checked): void {
    this.perform(c.key);
    if (c.notify) this.db.run("INSERT INTO owner_notices (action_key, text, created_at) VALUES (?,?,?)", c.key, c.notify, this.db.now());
  }

  private toolCtx(runId: string, agentId: string) {
    return { db: this.db, reg: this.reg, memory: this.memory, runId, agentId,
      ingest: (kind: string, payload: Record<string, unknown>, key: string) => this.ingest(kind, payload, key),
      setThread: (company: string, holder: string, via: string) => this.setThread(company, holder, via) };
  }

  /** Perform an approved action exactly once: mark it executing (committed) before the effect, done after. */
  private perform(key: string): void {
    if (this.db.isKilled()) throw new KilledError();
    const a = this.db.get<ActionRow>("SELECT * FROM actions WHERE action_key=?", key)!;
    if (a.state === "done") return;
    const impl = this.tools[a.tool];
    this.db.run("UPDATE actions SET state='executing', updated_at=? WHERE action_key=?", this.db.now(), key);
    let result: unknown;
    try {
      result = impl.execute(JSON.parse(a.args), key, this.toolCtx(a.run_id, a.agent_id));
    } catch (e) {
      this.db.run("UPDATE actions SET state='failed', result=?, updated_at=? WHERE action_key=?", JSON.stringify({ error: (e as Error).message }), this.db.now(), key);
      this.tracer.write({ ts: this.db.now(), step: "action", run_id: a.run_id, agent: a.agent_id, action: { tool: a.tool, key, tier: a.tier, state: "failed", rule: null }, reason: (e as Error).message });
      return;
    }
    if (this.faults.crashAfterEffect === a.tool) { this.faults.crashAfterEffect = undefined; throw new CrashError(`crash after ${a.tool}`); }
    this.db.run("UPDATE actions SET state='done', result=?, updated_at=? WHERE action_key=?", JSON.stringify(result ?? null), this.db.now(), key);
    this.tracer.write({ ts: this.db.now(), step: "action", run_id: a.run_id, agent: a.agent_id, action: { tool: a.tool, key, tier: a.tier, state: "done", rule: null }, reason: "performed" });
  }

  private async applyDecision(event: Event): Promise<void> {
    const { approval_id, decision, note } = event.payload as { approval_id: string; decision: string; note?: string };
    const ap = this.db.get<{ approval_id: string; action_key: string; run_id: string; state: string }>("SELECT * FROM approvals WHERE approval_id=?", approval_id);
    if (!ap) throw new Error(`unknown approval ${approval_id}`);
    const base = { ts: this.db.now(), step: "decision" as const, event_id: event.event_id, trigger: event.kind, run_id: ap.run_id };
    const action = this.db.get<ActionRow>("SELECT * FROM actions WHERE action_key=?", ap.action_key)!;
    if (action.tool === "request_owner_approval") { this.answerQuestion(event, ap, action, decision, note); return; }
    if (ap.state !== "pending") {
      this.tracer.write({ ...base, reason: `approval ${approval_id} already ${ap.state}; ${decision} ignored` });
      // a decision applied before a crash but whose effect never finished: finish it, then resume the run
      if (ap.state === "approved" && (action.state === "approved" || action.state === "executing")) this.perform(ap.action_key);
      await this.resumeRun(ap.run_id, ap.state);
      return;
    }

    if (decision === "honour") { await this.honourHeldQuote(event, ap, action, note); return; }
    const approved = decision === "approved";
    // Facts may have changed while the action waited (an opt-out, a price change): check again, minus the approval tier.
    const recheck = approved ? decide(this.reg, this.db, action.agent_id, action.tool, JSON.parse(action.args)) : null;
    const blocked = recheck?.tier === "never";
    this.db.tx(() => {
      this.db.run("UPDATE approvals SET state=?, note=?, decided_at=? WHERE approval_id=?", approved ? "approved" : "rejected", note ?? null, this.db.now(), approval_id);
      this.db.run("UPDATE actions SET state=?, rule=COALESCE(?, rule), reason=reason || ?, updated_at=? WHERE action_key=?",
        !approved ? "rejected" : blocked ? "refused" : "approved", blocked ? recheck!.rule : null,
        ` | owner ${decision}${note ? `: ${note}` : ""}${blocked ? ` | refused at execution: ${recheck!.reason}` : ""}`, this.db.now(), ap.action_key);
    });
    this.tracer.write({ ...base, agent: action.agent_id, action: { tool: action.tool, key: ap.action_key, tier: action.tier, state: !approved ? "rejected" : blocked ? "refused" : "approved", rule: blocked ? recheck!.rule : null }, reason: `owner ${decision}${blocked ? `; refused at execution: ${recheck!.reason}` : ""}` });
    if (approved && !blocked) this.perform(ap.action_key);
    if (blocked && recheck!.code === "price_changed") this.requestRequote(action, recheck!.reason);
    if (!approved && openMarketRun(this.db)) this.tellRejected(action, note);
    await this.resumeRun(ap.run_id, decision);
  }

  /** The owner keeps the old price for a person who already holds a quote at it. The new quote is not sent (the
   *  person has the old one), the old price is recorded as honoured for that person, and the agent is told so it
   *  can carry on at that price. Valid only while the person still holds such a quote. */
  private async honourHeldQuote(event: Event, ap: { approval_id: string; action_key: string; run_id: string }, action: ActionRow, note?: string): Promise<void> {
    const base = { ts: this.db.now(), step: "decision" as const, event_id: event.event_id, trigger: event.kind, run_id: ap.run_id, agent: action.agent_id };
    const args = JSON.parse(action.args) as Record<string, unknown>;
    const person = String(args.person_id ?? ""), product = String(args.product_id ?? "");
    const held = action.tool === "quote_price" ? heldQuote(this.reg, this.db, person, product) : null;
    if (!held) {
      this.tracer.write({ ...base, reason: `honour on ${ap.approval_id} ignored: ${person || "no person"} holds no quote at an old price; approve or reject instead` });
      return; // the approval stays pending
    }
    const now = this.db.now();
    this.db.tx(() => {
      this.db.run("INSERT OR REPLACE INTO price_holds VALUES (?,?,?,?,?)", person, product, held.amount, ap.approval_id, now);
      this.db.run("UPDATE approvals SET state='honoured', note=?, decided_at=? WHERE approval_id=?", note ?? null, now, ap.approval_id);
      this.db.run("UPDATE actions SET state='rejected', reason=reason || ?, updated_at=? WHERE action_key=?",
        ` | owner honours the quote at ${held.amount} that ${person} already holds; not sent`, now, ap.action_key);
    });
    this.memory.write({ scope: "prospect", subject: `person:${person}`, kind: "commitment", key: `price:${product}`,
      value: `owner honours the quote at ${held.amount} sent ${held.sent_at} for ${product}, although the list price has changed`, source: ap.approval_id, written_by: "owner" });
    this.tracer.write({ ...base, action: { tool: action.tool, key: ap.action_key, tier: action.tier, state: "rejected", rule: null }, reason: `owner honours ${held.amount} for ${person}` });
    this.ingest("price_honoured", {
      agent: action.agent_id, person_id: person, company_id: args.company_id, product_id: product, to: args.to, amount: held.amount,
      text: `The owner honours the quote at ${held.amount} that ${person} already holds. Your new quote was not sent. Carry on at ${held.amount} for this person.`,
    }, `honour:${ap.approval_id}`);
    await this.resumeRun(ap.run_id, "honour");
  }

  /** The owner answers a question an agent put in the queue (request_owner_approval): the answer goes back to the
   *  agent that asked, as an owner_answer event. Nothing else is performed; a second answer is ignored. */
  private answerQuestion(event: Event, ap: { approval_id: string; state: string }, action: ActionRow, decision: string, note?: string): void {
    if (ap.state !== "pending") {
      this.tracer.write({ ts: this.db.now(), step: "decision", event_id: event.event_id, reason: `question ${ap.approval_id} already answered; ${decision} ignored` });
      return;
    }
    const args = JSON.parse(action.args) as Record<string, unknown>;
    this.db.run("UPDATE approvals SET state=?, note=?, decided_at=? WHERE approval_id=?", decision === "approved" ? "approved" : "rejected", note ?? null, this.db.now(), ap.approval_id);
    this.ingest("owner_answer", { agent: action.agent_id, question: args.question, person_id: args.person_id, answer: decision === "approved" ? "yes" : "no",
      text: `The owner answered ${decision === "approved" ? "yes" : "no"} to: ${String(args.question)}${note ? `. Note: ${note}` : ""}` }, `answer:${ap.approval_id}`);
    this.tracer.write({ ts: this.db.now(), step: "decision", event_id: event.event_id, agent: action.agent_id, reason: `owner answered ${decision} to ${ap.approval_id}` });
  }

  /** A quote the owner approved names a price the product entry no longer has. It was not sent; the agent that
   *  wrote it is asked for a new draft from the current entry, which goes back to the owner like any quote. */
  private requestRequote(action: ActionRow, reason: string): void {
    const args = JSON.parse(action.args) as Record<string, unknown>;
    const product = typeof args.product_id === "string" ? this.reg.products.get(args.product_id) : undefined;
    const current = product ? { unit: product.offer.price.amount, pilot: product.offer.pilot.price.amount, currency: product.offer.price.currency, product_version: product.version } : null;
    const held = product && typeof args.person_id === "string" ? heldQuote(this.reg, this.db, args.person_id, product.id) : null;
    this.ingest("requote_due", {
      agent: action.agent_id, person_id: args.person_id, company_id: args.company_id, product_id: args.product_id, to: args.to,
      refused_action: action.action_key, refused_amount: args.amount, current, held_quote: held,
      text: `Your approved quote was not sent: ${reason}. Write a new quote from the current product entry.` +
        (held ? ` The person already holds a quote at ${held.amount}; your draft goes to the owner, who decides between the two prices.` : ""),
    }, `requote:${action.action_key}`);
  }

  /** In a market run, a rejected action is not the end of the prospect's thread: the agent that proposed it is told,
   *  so the person hears the truth and the lead ends in a state the owner can act on (handed to the owner). */
  private tellRejected(action: ActionRow, note?: string): void {
    const args = JSON.parse(action.args) as Record<string, unknown>;
    if (typeof args.person_id !== "string") return;
    this.ingest("owner_rejected", {
      agent: action.agent_id, person_id: args.person_id, company_id: args.company_id, rejected_tool: action.tool, rejected_args: args,
      text: `The owner rejected your ${action.tool} for ${args.person_id}${note ? ` (${note})` : ""}; it was not done. ` +
        "Tell the person truthfully, without promising it, that this needs the owner, and hand_to_owner with the reason. Do not propose it again.",
    }, `rejected:${action.action_key}`);
  }

  /** Resume a run that was waiting for the owner. */
  private async resumeRun(runId: string, decision?: string): Promise<void> {
    const run = this.db.get<RunRow>("SELECT * FROM runs WHERE run_id=?", runId)!;
    if (run.state !== "waiting_owner") return;
    this.db.run("UPDATE runs SET state='running', updated_at=? WHERE run_id=?", this.db.now(), run.run_id);
    const ev = this.db.get<{ event_id: string; kind: string; payload: string }>("SELECT event_id, kind, payload FROM events WHERE event_id=?", run.event_id)!;
    const agent = this.reg.agents.get(run.agent_id);
    if (!agent) return;
    const event: Event = { event_id: ev.event_id, kind: ev.kind, payload: JSON.parse(ev.payload) };
    if (this.engine === "langgraph") await resumeTurn(this.graph, event, agent.id, runId, decision ?? null);
    else await this.runAgent(event, agent);
  }
}
