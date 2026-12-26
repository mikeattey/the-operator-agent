// One SQLite database holds all run state: events, runs, the action log, approvals, the mail sandbox and control
// flags. One place for state means "did this happen?" has one answer, which is what makes exactly-once possible.
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const SCHEMA = `
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,           -- the market delivers some events twice; the second is dropped here
  state TEXT NOT NULL DEFAULT 'queued',      -- queued | running | done | failed
  attempts INTEGER NOT NULL DEFAULT 0, received_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_version INTEGER NOT NULL,
  state TEXT NOT NULL,                       -- running | waiting_owner | done | failed
  checkpoint TEXT NOT NULL,                  -- JSON: model output once received, next action index
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS actions (
  action_key TEXT PRIMARY KEY,               -- idempotency key: business key of the effect, not the request
  run_id TEXT NOT NULL, agent_id TEXT NOT NULL, tool TEXT NOT NULL, args TEXT NOT NULL,
  tier TEXT NOT NULL, rule TEXT, reason TEXT,
  state TEXT NOT NULL,                       -- awaiting_owner | approved | rejected | refused | executing | done | failed
  result TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS approvals (
  approval_id TEXT PRIMARY KEY, action_key TEXT NOT NULL UNIQUE, run_id TEXT NOT NULL,
  state TEXT NOT NULL,                       -- pending | approved | rejected
  summary TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL, decided_at TEXT);
CREATE TABLE IF NOT EXISTS owner_notices (
  notice_id INTEGER PRIMARY KEY AUTOINCREMENT, action_key TEXT, text TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS opt_outs (
  person_id TEXT PRIMARY KEY, source_message TEXT NOT NULL, recorded_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sandbox_mail (
  message_id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE,
  direction TEXT NOT NULL, person_id TEXT NOT NULL, to_addr TEXT NOT NULL, subject TEXT, body TEXT NOT NULL,
  sent_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS prospects (         -- who works where: added by research, the basis of R9
  person_id TEXT PRIMARY KEY, company_id TEXT NOT NULL, added_by TEXT NOT NULL, added_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS company_threads (   -- R9: the one agent that may contact a company now
  company_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, since TEXT NOT NULL,
  via TEXT NOT NULL);                          -- first contact <action key> | reply <event id> | owner <note>
CREATE TABLE IF NOT EXISTS price_holds (       -- the owner chose to honour a quote a person already holds after the price changed
  person_id TEXT NOT NULL, product_id TEXT NOT NULL, amount REAL NOT NULL, approval_id TEXT NOT NULL, decided_at TEXT NOT NULL,
  PRIMARY KEY (person_id, product_id));
CREATE TABLE IF NOT EXISTS model_spend (       -- R12: what each model call cost, by UTC day
  spend_id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, run_id TEXT NOT NULL, agent_id TEXT NOT NULL, model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS model_spend_day ON model_spend (day, agent_id);
CREATE TABLE IF NOT EXISTS deferred (          -- R12: events waiting for a cap to have room (events.state = 'deferred')
  event_id TEXT PRIMARY KEY, scope TEXT NOT NULL, since TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS calls (              -- R14: one booking per open slot
  slot TEXT PRIMARY KEY, person_id TEXT NOT NULL, company_id TEXT, booked_by TEXT NOT NULL, action_key TEXT NOT NULL, booked_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pipeline (           -- where each prospect stands
  person_id TEXT PRIMARY KEY, company_id TEXT, stage TEXT NOT NULL, reason TEXT, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS control (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS door_answers (       -- the market's front door: the first answer to each call, by tool and key
  tool TEXT NOT NULL, key TEXT NOT NULL, answer TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (tool, key));
CREATE TABLE IF NOT EXISTS sessions (           -- market runs opened by start_session (the world token is never stored)
  run_id TEXT PRIMARY KEY, client_name TEXT, goal TEXT, brief TEXT, products TEXT, deadline_at TEXT,
  mcp_url TEXT, expires_at TEXT, started_at TEXT NOT NULL, stopped_at TEXT);
CREATE TABLE IF NOT EXISTS world_sync (         -- the action log is the outbox: each done action pushed to the market world once
  action_key TEXT PRIMARY KEY, run_id TEXT NOT NULL, world_tool TEXT,
  state TEXT NOT NULL,                          -- retry | sent | failed | unbound
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, result TEXT, error TEXT, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS world_refs (         -- our approval id <-> the world's approval request
  approval_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, world_id TEXT, world_tool TEXT, state TEXT NOT NULL, error TEXT, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS world_facts (        -- what the market world says, read at connect and refreshed: leads, slots, policies
  run_id TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (run_id, name));
CREATE TABLE IF NOT EXISTS market_prices (      -- a market product's price, set by the owner (owner.changed); quotes are checked against it
  product_id TEXT PRIMARY KEY, price_cents INTEGER NOT NULL, source TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS owner_changes (      -- owner.changed events, to be applied in the market world's CRM
  event_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, error TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS graph_checkpoints (  -- LangGraph engine: where a turn's graph stands (thread = our run_id). Never a
  thread_id TEXT NOT NULL, checkpoint_ns TEXT NOT NULL DEFAULT '',  -- record of effects: the action log is that
  checkpoint_id TEXT NOT NULL, parent_id TEXT, checkpoint TEXT NOT NULL, metadata TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id));
CREATE TABLE IF NOT EXISTS graph_writes (       -- LangGraph engine: a node's pending writes, kept so a resume replays them
  thread_id TEXT NOT NULL, checkpoint_ns TEXT NOT NULL DEFAULT '', checkpoint_id TEXT NOT NULL,
  task_id TEXT NOT NULL, idx INTEGER NOT NULL, channel TEXT NOT NULL, value TEXT NOT NULL, task_path TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx));
`;

/** What belongs to one market run's world: cleared when the next run starts (after a copy is kept). Spend (the daily
 *  cap), sessions, relay answers, world facts and business memory stay. */
const RUN_TABLES = ["events", "runs", "actions", "approvals", "owner_notices", "opt_outs", "sandbox_mail", "prospects", "company_threads",
  "price_holds", "deferred", "calls", "pipeline", "world_sync", "world_refs", "market_prices", "owner_changes",
  "graph_checkpoints", "graph_writes"];

export class Db {
  readonly sql: DatabaseSync;
  readonly path: string;
  /** Simulated clock: the sales week runs compressed, so time comes from here, never from Date directly. */
  clock: () => string = () => new Date().toISOString();

  constructor(path: string) {
    this.path = path;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.sql = new DatabaseSync(path);
    this.sql.exec("PRAGMA busy_timeout = 5000"); // the loop, the front door and owner commands share the file
    this.sql.exec(SCHEMA);
  }

  now(): string { return this.clock(); }

  get<T>(q: string, ...p: (string | number | null)[]): T | undefined {
    return this.sql.prepare(q).get(...p) as T | undefined;
  }
  all<T>(q: string, ...p: (string | number | null)[]): T[] {
    return this.sql.prepare(q).all(...p) as T[];
  }
  run(q: string, ...p: (string | number | null)[]): { changes: number } {
    const r = this.sql.prepare(q).run(...p);
    return { changes: Number(r.changes) };
  }
  /** A new market run is a new world: the same people and slots, but nothing done yet. Keep a full copy of the
   *  database at `archive` (if given and not there yet), then clear what belonged to the run before. */
  freshRun(archive: string | null): void {
    if (archive && this.path !== ":memory:" && !existsSync(archive)) {
      mkdirSync(dirname(archive), { recursive: true });
      this.sql.exec(`VACUUM INTO '${archive.replace(/'/g, "''")}'`);
    }
    const has = (t: string) => !!this.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", t);
    this.tx(() => {
      for (const t of RUN_TABLES) if (has(t)) this.run(`DELETE FROM ${t}`);
      if (has("memory")) this.run("DELETE FROM memory WHERE scope IN ('prospect','work')");
    });
  }

  tx<T>(fn: () => T): T {
    this.sql.exec("BEGIN IMMEDIATE");
    try { const r = fn(); this.sql.exec("COMMIT"); return r; } catch (e) { this.sql.exec("ROLLBACK"); throw e; }
  }

  // ---- kill switch ----
  isKilled(): boolean { return this.get<{ value: string }>("SELECT value FROM control WHERE key='killed'")?.value === "1"; }
  setKilled(on: boolean): void {
    this.run("INSERT INTO control VALUES ('killed', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at", on ? "1" : "0", this.now());
  }

  close(): void { this.sql.close(); }
}
