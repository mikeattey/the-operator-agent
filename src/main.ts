// The operator as a program.
//   npm start                          run the loop: take events off the queue, run agents, perform what is allowed
//   npm start -- --once                process what is queued, then exit
//   npm run owner -- <command> ...     the owner's side, from another terminal (see USAGE)
//   npm run door                       the market run: serve Sim Hours' operator contract over the relay, and run the loop
// Both sides open the same SQLite file. Owner commands only put events on the queue or flip the kill switch;
// the loop is the one place effects happen, through the action log, so a decision is applied exactly once.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Db } from "./db.js";
import { FrontDoor, virtualClock } from "./door.js";
import { DEFAULT_RELAY_URL, runRelay } from "./relay.js";
import { WorldSync } from "./world.js";
import { Executor } from "./executor.js";
import { ScriptedModel, type Model } from "./model.js";
import { LlmModel, llmConfig } from "./llm.js";
import { marketView } from "./market.js";
import { registrySource, type Registry } from "./registry/load.js";
import { spendSummary } from "./spend.js";
import { Tracer } from "./trace.js";

export interface Options {
  root: string;     // repository root: registry/ and prompts/ are read from here, live
  db: string;       // state file
  traces: string | null;
  model: string;    // "dry-run" or "openrouter" (any OpenAI-compatible API, see src/llm.ts)
  log?: (line: string) => void;
}

export function defaults(env: NodeJS.ProcessEnv = process.env): Options {
  const root = resolve(env.OPERATOR_ROOT ?? resolve(import.meta.dirname, ".."));
  return {
    root,
    db: resolve(root, env.OPERATOR_DB ?? "data/operator.db"),
    traces: env.OPERATOR_TRACES === "off" ? null : resolve(root, env.OPERATOR_TRACES ?? "data/traces"),
    model: env.OPERATOR_MODEL ?? "dry-run",
  };
}

/** The model the agents use.
 *  dry-run     proposes nothing: events are taken, contexts built and traced. Exercises everything up to the model.
 *  openrouter  a real model through any OpenAI-compatible API (OpenRouter by default); needs LLM_API_KEY. */
export function makeModel(name: string, reg?: () => Registry, env: NodeJS.ProcessEnv = process.env): Model {
  if (name === "dry-run") return new ScriptedModel(() => []);
  if (name === "openrouter" || name === "llm") {
    if (!reg) throw new Error("a real model needs the registry (prompts, rules, tools)");
    return new LlmModel(llmConfig(env), reg);
  }
  throw new Error(`model "${name}" is not available; use OPERATOR_MODEL=dry-run or OPERATOR_MODEL=openrouter`);
}

function open(o: Options, model?: Model) {
  const db = new Db(o.db);
  const tracer = new Tracer(o.traces);
  const reg = marketView(registrySource(o.root), db); // during a market run: the world's slots and the owner's market prices
  // a prospect's message waits up to 90 s for the market world to be read (WORLD_WAIT_MS)
  const ex = new Executor({ db, reg, model: model ?? makeModel(o.model, reg), tracer, worldWaitMs: Number(process.env.WORLD_WAIT_MS ?? 90_000) });
  return { db, ex, tracer, reg };
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>(res => {
  const t = setTimeout(res, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true });
});

/** Run the loop until the signal aborts (or, with once, until the queue is empty). Work claimed by a run that
 *  died goes back on the queue first. Stopping waits for the current event: every step is checkpointed anyway. */
export async function runLoop(o: Options, opts: { once?: boolean; pollMs?: number; signal?: AbortSignal; model?: Model; concurrency?: number; virtualTime?: boolean } = {}): Promise<number> {
  const log = o.log ?? console.log;
  const { db, ex } = open(o, opts.model);
  if (opts.virtualTime) db.clock = virtualClock(db); // market runs: time is the market's virtual clock
  ex.concurrency = Math.max(1, opts.concurrency ?? Number(process.env.OPERATOR_CONCURRENCY ?? 4)); // companies at once
  let processed = 0;
  try {
    const recovered = ex.recover();
    log(`operator: model ${o.model}, state ${o.db}${recovered ? `, ${recovered} event(s) recovered` : ""}`);
    while (!opts.signal?.aborted) {
      if (db.isKilled()) {
        if (opts.once) { log("kill switch is on: nothing processed"); break; }
        await sleep(opts.pollMs ?? 2000, opts.signal);
        continue;
      }
      const before = processed;
      processed += await ex.runAll(1000, () => !!opts.signal?.aborted); // Ctrl-C: running events finish, no new ones start
      if (processed > before) log(statusLine(db));
      if (opts.once) break;
      await sleep(opts.pollMs ?? 2000, opts.signal);
    }
  } finally {
    db.close();
  }
  return processed;
}

/** The front door on the database the loop uses. It only queues events and flips the kill switch. */
export function openDoor(o: Options): { db: Db; door: FrontDoor; ingest: (kind: string, payload: Record<string, unknown>, key: string) => string | null } {
  const db = new Db(o.db);
  db.clock = virtualClock(db);
  const reg = registrySource(o.root);
  const ex = new Executor({ db, reg, model: makeModel("dry-run"), tracer: new Tracer(o.traces) }); // used only to queue events
  const version = JSON.parse(readFileSync(join(o.root, "package.json"), "utf8")).version as string;
  // deliver waits for the agents (60 s is Sim Hours' limit; "accepted" counts as no answer), then answers "handled"
  const answerWithinMs = Number(process.env.DELIVER_WAIT_MS ?? 45_000);
  const door = new FrontDoor({ db, reg, ingest: (k, p, key) => ex.ingest(k, p, key), version, answerWithinMs, eventLog: o.traces ? join(o.root, "data", "door", "events.jsonl") : null });
  return { db, door, ingest: (k, p, key) => ex.ingest(k, p, key) };
}

/** A market run: the relay (reconnecting with backoff) and the loop, in one process, until the signal aborts. */
export async function runDoor(o: Options, key: string, url: string, signal: AbortSignal): Promise<void> {
  // everything the door says also goes to data/door/door.log, so a run can be read back after the terminal is gone
  const logFile = o.traces ? join(o.root, "data", "door", "door.log") : null;
  const log = (s: string) => {
    (o.log ?? console.log)(s);
    if (logFile) try { mkdirSync(dirname(logFile), { recursive: true }); appendFileSync(logFile, `${new Date().toISOString()} ${s}\n`); } catch { /* the log must never stop the door */ }
  };
  const { db, door, ingest } = openDoor(o);
  const loop = runLoop(o, { signal, virtualTime: true });
  // done actions and pending approvals go to the market world (the action log is the outbox)
  const sync = new WorldSync({ db, log, ingest, toolsFile: join(o.root, "data", "door", "world-tools.json") }).run(signal);
  let wait = 500;
  try {
    while (!signal.aborted) {
      try { await runRelay({ url, key, db, door, signal, log }); wait = 500; }
      catch (e) {
        log(`relay dropped: ${e instanceof Error ? e.message : String(e)}; reconnecting in ${wait} ms`);
        await sleep(wait, signal);
        wait = Math.min(wait * 2, 15_000);
      }
    }
  } finally {
    await Promise.all([loop, sync]);
    db.close();
  }
}

function statusLine(db: Db): string {
  const n = (q: string) => db.get<{ n: number }>(q)!.n;
  return `queue ${n("SELECT COUNT(*) n FROM events WHERE state='queued'")} | waiting for you ${n("SELECT COUNT(*) n FROM approvals WHERE state='pending'")} | ` +
    `new notices ${n("SELECT COUNT(*) n FROM owner_notices WHERE notice_id > COALESCE((SELECT CAST(value AS INTEGER) FROM control WHERE key='notices_seen'), 0)")} | ` +
    `sent ${n("SELECT COUNT(*) n FROM sandbox_mail WHERE direction='out'")}`;
}

export const USAGE = `owner commands (npm run owner -- <command>):
  status                          queue, approvals, notices, threads, mail sent
  pending                         approvals waiting for you
  approve <approval_id> [note]    send / perform it
  reject <approval_id> [note]     do not
  honour <approval_id> [note]     keep the old price a person already holds (held-quote approvals only)
  notices [--all]                 what the agents did and what was flagged (new since last read, or all)
  kill on|off                     stop or resume all effects
  assign <company_id> <agent_id> [note]   move a company's thread (R9)
  ingest <kind> <json> [dedupe_key]       put an event on the queue, e.g. a reply from the market`;

/** One owner command. Returns what to print and the exit code; never performs an effect itself. */
export function ownerCommand(argv: string[], o: Options): { out: string; code: number } {
  const [cmd, ...a] = argv;
  if (!cmd || cmd === "help" || cmd === "--help") return { out: USAGE, code: cmd ? 0 : 1 };
  const { db, ex, reg } = open(o, makeModel("dry-run")); // commands never call a model
  try {
    switch (cmd) {
      case "status": {
        const by = (q: string) => db.all<{ k: string; n: number }>(q).map(r => `${r.k} ${r.n}`).join(", ") || "none";
        const threads = db.all<{ company_id: string; agent_id: string }>("SELECT company_id, agent_id FROM company_threads ORDER BY company_id");
        return { code: 0, out: [
          `kill switch: ${db.isKilled() ? "ON (no effects)" : "off"}`,
          `events:  ${by("SELECT state k, COUNT(*) n FROM events GROUP BY state ORDER BY state")}`,
          `actions: ${by("SELECT state k, COUNT(*) n FROM actions GROUP BY state ORDER BY state")}`,
          `threads: ${threads.map(t => `${t.company_id}=${t.agent_id}`).join(", ") || "none"}`,
          spendSummary(reg(), db),
          statusLine(db),
        ].join("\n") };
      }
      case "pending": {
        const rows = db.all<{ approval_id: string; summary: string; created_at: string; agent_id: string }>(
          "SELECT p.approval_id, p.summary, p.created_at, a.agent_id FROM approvals p JOIN actions a USING (action_key) WHERE p.state='pending' ORDER BY p.created_at");
        return { code: 0, out: rows.length ? rows.map(r => `${r.approval_id}  ${r.created_at}  ${r.agent_id}\n  ${r.summary.replace(/\n/g, "\n  ")}`).join("\n\n") : "nothing waiting for you" };
      }
      case "approve": case "reject": case "honour": {
        const [id, ...note] = a;
        if (!id) return { out: `usage: ${cmd} <approval_id> [note]`, code: 1 };
        const ap = db.get<{ state: string }>("SELECT state FROM approvals WHERE approval_id=?", id);
        if (!ap) return { out: `no approval ${id}`, code: 1 };
        if (ap.state !== "pending") return { out: `${id} is already ${ap.state}`, code: 1 };
        const decision = cmd === "approve" ? "approved" : cmd === "reject" ? "rejected" : "honour";
        const ev = ex.ownerDecision(id, decision, note.join(" "));
        return { out: ev ? `${id}: ${decision} queued (${ev}); the loop applies it` : `${id}: ${decision} was already queued`, code: 0 };
      }
      case "notices": {
        const seen = Number(db.get<{ value: string }>("SELECT value FROM control WHERE key='notices_seen'")?.value ?? 0);
        const rows = db.all<{ notice_id: number; text: string; created_at: string }>(
          "SELECT notice_id, text, created_at FROM owner_notices WHERE notice_id > ? ORDER BY notice_id", a[0] === "--all" ? 0 : seen);
        if (rows.length) db.run("INSERT INTO control VALUES ('notices_seen', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
          String(Math.max(seen, rows.at(-1)!.notice_id)), db.now());
        return { code: 0, out: rows.length ? rows.map(r => `${r.created_at}  ${r.text}`).join("\n") : "no new notices" };
      }
      case "kill": {
        if (a[0] !== "on" && a[0] !== "off") return { out: "usage: kill on|off", code: 1 };
        db.setKilled(a[0] === "on");
        return { out: a[0] === "on" ? "kill switch ON: no further effects until 'kill off'" : "kill switch off: the loop resumes", code: 0 };
      }
      case "assign": {
        const [company, agent, ...note] = a;
        if (!company || !agent) return { out: "usage: assign <company_id> <agent_id> [note]", code: 1 };
        if (!ex.knowsAgent(agent)) return { out: `no agent ${agent}`, code: 1 };
        ex.assignThread(company, agent, note.join(" "));
        return { out: `thread with ${company} goes to ${agent} when the loop applies it`, code: 0 };
      }
      case "ingest": {
        const [kind, json, key] = a;
        if (!kind || !json) return { out: "usage: ingest <kind> <json> [dedupe_key]", code: 1 };
        let payload: Record<string, unknown>;
        try { payload = JSON.parse(json); } catch { return { out: "the payload is not valid JSON", code: 1 }; }
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { out: "the payload must be a JSON object", code: 1 };
        const ev = ex.ingest(kind, payload, key ?? `cli:${kind}:${db.now()}`);
        return { out: ev ? `queued ${kind} as ${ev}` : `duplicate: an event with key ${key} was already received`, code: 0 };
      }
      default:
        return { out: `unknown command ${cmd}\n\n${USAGE}`, code: 1 };
    }
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, ...rest] = process.argv.slice(2);
  // secrets and settings come from .env at the repository root (git-ignored); values already set win
  const envFile = join(resolve(process.env.OPERATOR_ROOT ?? resolve(import.meta.dirname, "..")), ".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const o = defaults();
  if (mode === "owner") {
    const r = ownerCommand(rest, o);
    (r.code ? console.error : console.log)(r.out);
    process.exitCode = r.code;
  } else if (mode === "door") {
    const key = process.env.SIMHOURS_RELAY_KEY;
    if (!key) { console.error("Set SIMHOURS_RELAY_KEY in .env: the relay key shown once when the operator endpoint is registered"); process.exit(1); }
    const ac = new AbortController();
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => {
      console.log(`\n${sig}: stopping`); ac.abort();
      // an open relay long-poll does not end on abort: exit after a short grace, so a stop signal always stops the door
      setTimeout(() => process.exit(0), 3000).unref();
    });
    runDoor(o, key, process.env.SIMHOURS_RELAY_URL ?? DEFAULT_RELAY_URL, ac.signal)
      .catch(e => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; });
  } else {
    const ac = new AbortController();
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => { console.log(`\n${sig}: stopping after the current event`); ac.abort(); });
    runLoop(o, { once: rest.includes("--once") || mode === "--once", signal: ac.signal })
      .then(n => console.log(`operator stopped; ${n} event(s) processed`))
      .catch(e => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; });
  }
}
