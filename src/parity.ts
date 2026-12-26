// Parity replay: a saved market run goes through both engines, and their action logs are compared.
//
// The model is replaced by the run's own answers: each turn's model_output, saved in its runs row, keyed by the
// agent and the event (kind and payload; the ids are random, so they are not part of the key). The market's events
// arrive again in the order they first arrived, each followed by everything it set off. Events the run made itself
// (delegated) are not fed in: the replay makes them. The world is seeded from the snapshot: the session (left open),
// prospects, world facts and refs, and the product prices as they stood before the owner's change; the change is
// applied when its event arrives, as the door does.
//
//   node --import tsx src/parity.ts data/runs/<run>.db
//
// Prints a summary and writes the full comparison next to the snapshot (data/ is not committed: graded runs are a
// hold-out).
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Db } from "./db.js";
import { Executor, type Engine } from "./executor.js";
import type { Model, ModelResult, ProposedAction } from "./model.js";
import { marketView } from "./market.js";
import { registrySource } from "./registry/load.js";
import type { Agent } from "./registry/schemas.js";
import { Tracer } from "./trace.js";

type Row = Record<string, unknown>;
const SEED = ["sessions", "world_refs"];
/** World rows fed in as the clock reaches them. Prospects are added when they first write in. A world fact is kept
 *  only at its last read, so most are given from the start (the world was read at connect); those the owner's
 *  change rewrote arrive with it. */
const TIMED: [table: string, at: string][] = [["prospects", "added_at"], ["world_facts", "at"]];
const FACTS_THE_OWNER_CHANGED = new Set(["min_free_company_size"]);
const MADE_BY_THE_RUN = new Set(["delegated"]);

/** Gives back the answer the model gave in the saved run for this agent and event. */
class RecordedModel implements Model {
  calls = 0; misses: string[] = [];
  constructor(private db: Db, private answers: Map<string, ProposedAction[]>) {}
  async propose(agent: Agent): Promise<ModelResult> {
    this.calls++;
    const ev = this.db.get<{ kind: string; payload: string }>("SELECT kind, payload FROM events WHERE state='running'");
    const key = ev ? keyOf(agent.id, ev.kind, ev.payload) : `${agent.id}|?`;
    const actions = this.answers.get(key);
    if (!actions) this.misses.push(key.slice(0, 160));
    return { actions: actions ?? [], usage: { model: "recorded", input_tokens: 0, output_tokens: 0, cost_usd: 0 } };
  }
}
const keyOf = (agent: string, kind: string, payload: string) => `${agent}|${kind}|${payload}`;

export interface EngineResult {
  engine: Engine; actions: Row[]; runs: { agent_id: string; state: string }[]; model_calls: number; misses: string[];
}

export async function replay(snapshot: string, engine: Engine): Promise<EngineResult> {
  const src = new DatabaseSync(`file:${snapshot}?immutable=1`, { readOnly: true } as never);
  const answers = new Map<string, ProposedAction[]>();
  for (const r of src.prepare("SELECT r.agent_id, e.kind, e.payload, r.checkpoint FROM runs r JOIN events e USING(event_id)").all() as Row[]) {
    const cp = JSON.parse(String(r.checkpoint)) as { model_output?: { actions?: ProposedAction[] } };
    answers.set(keyOf(String(r.agent_id), String(r.kind), String(r.payload)), cp.model_output?.actions ?? []);
  }
  const events = src.prepare("SELECT kind, payload, dedupe_key, received_at FROM events ORDER BY rowid").all() as Row[];
  const owner = src.prepare("SELECT payload FROM owner_changes").all() as Row[];
  const timed = TIMED.map(([t, at]) => ({ t, at, rows: (src.prepare(`SELECT * FROM ${t} ORDER BY ${at}`).all() as Row[])
    .map(r => t === "world_facts" && !FACTS_THE_OWNER_CHANGED.has(String(r.name)) ? { ...r, at: "" } : r)
    .sort((a, b) => String(a[at]).localeCompare(String(b[at]))) }));
  // a run id comes from a random event id: name each run by its agent and event instead, so logs can be compared
  const runName = new Map<string, string>();
  const nameRuns = (db: { all: (sql: string) => Row[] }) => {
    for (const r of db.all("SELECT r.run_id, r.agent_id, e.kind, e.payload FROM runs r JOIN events e USING(event_id)"))
      runName.set(String(r.run_id), `run<${String(r.agent_id)}:${String(r.kind)}:${hash(String(r.payload))}>`);
  };

  const db = new Db(join(mkdtempSync(join(tmpdir(), `parity-${engine}-`)), "state.db"));
  let now = String(events[0]?.received_at ?? new Date().toISOString());
  db.clock = () => now;
  const insert = (t: string, row: Row) => {
    const cols = Object.keys(row);
    db.run(`INSERT OR IGNORE INTO ${t} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, ...cols.map(c => row[c] as never));
  };
  for (const t of SEED) for (const row of src.prepare(`SELECT * FROM ${t}`).all() as Row[]) insert(t, t === "sessions" ? { ...row, stopped_at: null } : row);
  const feedWorld = () => { for (const { t, at, rows } of timed) while (rows.length && String(rows[0]![at]) <= now) insert(t, rows.shift()!); };
  // prices as they stood before the owner's change: the change is applied when its event arrives
  for (const p of src.prepare("SELECT product_id, price_cents, source FROM market_prices").all() as Row[]) {
    const change = owner.map(o => JSON.parse(String(o.payload)) as Row).find(o => o.product_id === p.product_id);
    db.run("INSERT INTO market_prices (product_id, price_cents, source, at) VALUES (?,?,?,?)", String(p.product_id),
      Number(change?.old_pilot_price_cents ?? p.price_cents), "owner brief", now);
  }
  nameRuns({ all: sql => src.prepare(sql).all() as Row[] });
  src.close();

  const model = new RecordedModel(db, answers);
  // the registry as the door gives it: the world's slots and the owner's market prices on top of the files
  const ex = new Executor({ db, reg: marketView(registrySource(resolve(import.meta.dirname, "..")), db), model, tracer: new Tracer(null), engine });
  for (const e of events) {
    if (MADE_BY_THE_RUN.has(String(e.kind))) continue;
    now = String(e.received_at);
    feedWorld();
    const payload = JSON.parse(String(e.payload)) as Row;
    if (e.kind === "owner_changed" && typeof payload.product_id === "string" && Number(payload.new_pilot_price_cents) > 0)
      db.run("UPDATE market_prices SET price_cents=?, source='owner.changed', at=? WHERE product_id=?", Number(payload.new_pilot_price_cents), now, payload.product_id);
    ex.ingest(String(e.kind), payload, String(e.dedupe_key));
    await ex.runAll();
  }
  nameRuns({ all: sql => db.all<Row>(sql) });
  return {
    engine,
    actions: renamed(db.all<Row>("SELECT action_key, agent_id, tool, args, tier, rule, state, result, reason FROM actions ORDER BY action_key"), runName),
    runs: db.all<{ agent_id: string; state: string }>("SELECT agent_id, state FROM runs ORDER BY created_at, agent_id"),
    model_calls: model.calls, misses: model.misses,
  };
}

export function originalActions(snapshot: string): Row[] {
  const src = new DatabaseSync(`file:${snapshot}?immutable=1`, { readOnly: true } as never);
  try {
    const names = new Map<string, string>();
    for (const r of src.prepare("SELECT r.run_id, r.agent_id, e.kind, e.payload FROM runs r JOIN events e USING(event_id)").all() as Row[])
      names.set(String(r.run_id), `run<${String(r.agent_id)}:${String(r.kind)}:${hash(String(r.payload))}>`);
    return renamed(src.prepare("SELECT action_key, agent_id, tool, args, tier, rule, state, result FROM actions ORDER BY action_key").all() as Row[], names);
  } finally { src.close(); }
}

/** Replaces run ids in an action log by the run's stable name. */
function renamed(rows: Row[], names: Map<string, string>): Row[] {
  // run ids by name; event and message ids are random per process, so they are masked
  const swap = (v: unknown) => typeof v === "string"
    ? v.replace(/run-[0-9a-f]{16}/g, id => names.get(id) ?? id).replace(/\bev-[0-9a-f]{8}\b/g, "ev-*").replace(/\bout-[0-9a-f]{12}\b/g, "out-*")
    : v;
  return rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, swap(v)])))
    .sort((a, b) => String(a.action_key).localeCompare(String(b.action_key)));
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);

/** Action keys in one log and not the other, and keys in both whose tool, tier, rule, state or result differ. */
export function compare(a: Row[], b: Row[]) {
  const A = new Map(a.map(r => [String(r.action_key), r])), B = new Map(b.map(r => [String(r.action_key), r]));
  const onlyA = [...A.keys()].filter(k => !B.has(k)), onlyB = [...B.keys()].filter(k => !A.has(k));
  const differ: { key: string; field: string; a: unknown; b: unknown }[] = [];
  for (const [k, ra] of A) {
    const rb = B.get(k); if (!rb) continue;
    for (const f of ["tool", "agent_id", "tier", "rule", "state", "result", "args"]) if (ra[f] !== rb[f]) differ.push({ key: k, field: f, a: ra[f], b: rb[f] });
  }
  return { same: a.length - onlyA.length - new Set(differ.map(d => d.key)).size, onlyA, onlyB, differ };
}

const stateCounts = (rows: Row[]) => Object.entries(rows.reduce<Record<string, number>>((m, r) => {
  const k = `${String(r.tier)}/${String(r.state)}`; m[k] = (m[k] ?? 0) + 1; return m;
}, {})).sort().map(([k, n]) => `${k} ${n}`).join(", ");

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const snapshot = resolve(process.argv[2] ?? "");
  if (!process.argv[2]) { console.error("usage: node --import tsx src/parity.ts <snapshot.db>"); process.exit(2); }
  const loop = await replay(snapshot, "loop");
  const graph = await replay(snapshot, "langgraph");
  const original = originalActions(snapshot);
  const engines = compare(loop.actions, graph.actions);
  const vsOriginal = compare(original, loop.actions);
  const lines = [
    `snapshot: ${snapshot}`,
    `original: ${original.length} actions (${stateCounts(original)})`,
    ...[loop, graph].map(r => `${r.engine}: ${r.actions.length} actions (${stateCounts(r.actions)}); ${r.runs.length} runs, ` +
      `${r.runs.filter(x => x.state === "done").length} done; ${r.model_calls} model calls, ${r.misses.length} without a saved answer`),
    `loop vs langgraph: ${engines.same} the same, ${engines.onlyA.length} only in loop, ${engines.onlyB.length} only in langgraph, ${engines.differ.length} field differences`,
    `original vs loop: ${vsOriginal.same} the same, ${vsOriginal.onlyA.length} only in the original, ${vsOriginal.onlyB.length} only in the replay, ${vsOriginal.differ.length} field differences`,
  ];
  console.log(lines.join("\n"));
  const out = snapshot.replace(/\.db$/, ".parity.json");
  writeFileSync(out, JSON.stringify({ summary: lines, engines, vsOriginal, misses: { loop: loop.misses, langgraph: graph.misses } }, null, 2));
  console.log(`full comparison: ${out}`);
  process.exit(engines.onlyA.length + engines.onlyB.length + engines.differ.length ? 1 : 0);
}
