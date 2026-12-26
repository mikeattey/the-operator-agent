// LangGraph's checkpointer, on our own SQLite database (node:sqlite, no native module). It keeps where a turn's graph
// stands, keyed by our run_id as LangGraph's thread_id, in the same file as the action log.
//
// What it is NOT: a record of what was done. An effect happens only through perform(action_key) and the action log is
// its record; a graph node that runs again after a crash finds the key there and skips it. If this table and the
// action log ever disagree, the action log wins.
import {
  BaseCheckpointSaver, WRITES_IDX_MAP, compareWritesSortKeys, copyCheckpoint, getCheckpointId, writesSortKey,
  type Checkpoint, type CheckpointListOptions, type CheckpointMetadata, type CheckpointPendingWrite,
  type CheckpointTuple, type PendingWrite,
} from "@langchain/langgraph-checkpoint";
import type { RunnableConfig } from "@langchain/core/runnables";
import type { Db } from "./db.js";

interface CpRow { thread_id: string; checkpoint_ns: string; checkpoint_id: string; parent_id: string | null; checkpoint: string; metadata: string }
interface WriteRow { task_id: string; idx: number; channel: string; value: string; task_path: string }

const text = (b: Uint8Array) => new TextDecoder().decode(b);

export class SqliteCheckpointer extends BaseCheckpointSaver {
  constructor(private readonly db: Db) { super(); }

  private async tuple(row: CpRow): Promise<CheckpointTuple> {
    const cfg = { thread_id: row.thread_id, checkpoint_ns: row.checkpoint_ns };
    const tuple: CheckpointTuple = {
      config: { configurable: { ...cfg, checkpoint_id: row.checkpoint_id } },
      checkpoint: await this.serde.loadsTyped("json", row.checkpoint) as Checkpoint,
      metadata: await this.serde.loadsTyped("json", row.metadata) as CheckpointMetadata,
      pendingWrites: await this.pending(row.thread_id, row.checkpoint_ns, row.checkpoint_id),
    };
    if (row.parent_id) tuple.parentConfig = { configurable: { ...cfg, checkpoint_id: row.parent_id } };
    return tuple;
  }

  /** A checkpoint's pending writes, in the order LangGraph applies them (writesSortKey). */
  private async pending(thread: string, ns: string, id: string): Promise<CheckpointPendingWrite[]> {
    const rows = this.db.all<WriteRow>(
      "SELECT task_id, idx, channel, value, task_path FROM graph_writes WHERE thread_id=? AND checkpoint_ns=? AND checkpoint_id=?", thread, ns, id);
    rows.sort((a, b) => compareWritesSortKeys(writesSortKey(a.task_path, a.task_id, a.idx), writesSortKey(b.task_path, b.task_id, b.idx)));
    return Promise.all(rows.map(async r => [r.task_id, r.channel, await this.serde.loadsTyped("json", r.value)] as CheckpointPendingWrite));
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const thread = config.configurable?.thread_id as string | undefined;
    if (thread === undefined) return undefined;
    const ns = (config.configurable?.checkpoint_ns as string | undefined) ?? "";
    const id = getCheckpointId(config);
    const row = id
      ? this.db.get<CpRow>("SELECT * FROM graph_checkpoints WHERE thread_id=? AND checkpoint_ns=? AND checkpoint_id=?", thread, ns, id)
      : this.db.get<CpRow>("SELECT * FROM graph_checkpoints WHERE thread_id=? AND checkpoint_ns=? ORDER BY checkpoint_id DESC LIMIT 1", thread, ns);
    return row ? this.tuple(row) : undefined;
  }

  async *list(config: RunnableConfig, options?: CheckpointListOptions): AsyncGenerator<CheckpointTuple> {
    const where: string[] = [];
    const args: string[] = [];
    const c = config.configurable ?? {};
    if (c.thread_id !== undefined) { where.push("thread_id=?"); args.push(String(c.thread_id)); }
    if (c.checkpoint_ns !== undefined) { where.push("checkpoint_ns=?"); args.push(String(c.checkpoint_ns)); }
    if (c.checkpoint_id) { where.push("checkpoint_id=?"); args.push(String(c.checkpoint_id)); }
    const before = options?.before?.configurable?.checkpoint_id;
    if (before) { where.push("checkpoint_id<?"); args.push(String(before)); }
    const rows = this.db.all<CpRow>(
      `SELECT * FROM graph_checkpoints${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY thread_id, checkpoint_ns, checkpoint_id DESC`, ...args);
    let left = options?.limit;
    for (const row of rows) {
      const tuple = await this.tuple(row);
      const filter = options?.filter;
      if (filter && !Object.entries(filter).every(([k, v]) => (tuple.metadata as Record<string, unknown> | undefined)?.[k] === v)) continue;
      if (left !== undefined) { if (left <= 0) break; left--; }
      yield tuple;
    }
  }

  async put(config: RunnableConfig, checkpoint: Checkpoint, metadata: CheckpointMetadata): Promise<RunnableConfig> {
    const thread = config.configurable?.thread_id as string | undefined;
    if (thread === undefined) throw new Error("graph checkpoint without a thread_id (the run_id)");
    const ns = (config.configurable?.checkpoint_ns as string | undefined) ?? "";
    const [[, cp], [, meta]] = await Promise.all([this.serde.dumpsTyped(copyCheckpoint(checkpoint)), this.serde.dumpsTyped(metadata)]);
    this.db.run(
      "INSERT OR REPLACE INTO graph_checkpoints (thread_id, checkpoint_ns, checkpoint_id, parent_id, checkpoint, metadata, created_at) VALUES (?,?,?,?,?,?,?)",
      thread, ns, checkpoint.id, (config.configurable?.checkpoint_id as string | undefined) ?? null, text(cp), text(meta), this.db.now());
    return { configurable: { thread_id: thread, checkpoint_ns: ns, checkpoint_id: checkpoint.id } };
  }

  async putWrites(config: RunnableConfig, writes: PendingWrite[], taskId: string, taskPath = ""): Promise<void> {
    const thread = config.configurable?.thread_id as string | undefined;
    const id = config.configurable?.checkpoint_id as string | undefined;
    if (thread === undefined || id === undefined) throw new Error("graph writes without a thread_id or checkpoint_id");
    const ns = (config.configurable?.checkpoint_ns as string | undefined) ?? "";
    const rows = await Promise.all(writes.map(async ([channel, value], i) => {
      const [, v] = await this.serde.dumpsTyped(value);
      return { channel, idx: WRITES_IDX_MAP[channel] ?? i, value: text(v) };
    }));
    this.db.tx(() => {
      for (const r of rows) {
        // special channels (negative idx: errors, interrupts) may be rewritten; ordinary writes are kept as first written
        this.db.run(`INSERT ${r.idx < 0 ? "OR REPLACE" : "OR IGNORE"} INTO graph_writes (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, value, task_path) VALUES (?,?,?,?,?,?,?,?)`,
          thread, ns, id, taskId, r.idx, r.channel, r.value, taskPath);
      }
    });
  }

  async deleteThread(threadId: string): Promise<void> {
    this.db.tx(() => {
      this.db.run("DELETE FROM graph_checkpoints WHERE thread_id=?", threadId);
      this.db.run("DELETE FROM graph_writes WHERE thread_id=?", threadId);
    });
  }
}
