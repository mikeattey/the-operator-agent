import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Annotation, Command, END, START, StateGraph, interrupt } from "@langchain/langgraph";
import { emptyCheckpoint } from "@langchain/langgraph-checkpoint";
import { Db } from "./db.js";
import { SqliteCheckpointer } from "./graph-checkpoint.js";

const cfg = (thread: string, id?: string) => ({ configurable: { thread_id: thread, checkpoint_ns: "", ...(id ? { checkpoint_id: id } : {}) } });
const cp = (id: string, values: Record<string, unknown> = {}) => ({ ...emptyCheckpoint(), id, channel_values: values });

test("graph checkpoints: put, get the latest or a named one, list newest first, parent link", async () => {
  const saver = new SqliteCheckpointer(new Db(":memory:"));
  const first = await saver.put(cfg("run-a"), cp("0001", { n: 1 }), { source: "input", step: -1, parents: {} });
  await saver.put(first, cp("0002", { n: 2 }), { source: "loop", step: 0, parents: {} });
  await saver.put(cfg("run-b"), cp("0001", { n: 9 }), { source: "input", step: -1, parents: {} });

  const latest = await saver.getTuple(cfg("run-a"));
  assert.equal(latest?.checkpoint.id, "0002");
  assert.deepEqual(latest?.checkpoint.channel_values, { n: 2 });
  assert.equal(latest?.parentConfig?.configurable?.checkpoint_id, "0001");
  assert.equal((await saver.getTuple(cfg("run-a", "0001")))?.checkpoint.channel_values.n, 1);
  assert.equal(await saver.getTuple(cfg("run-none")), undefined);

  const ids: string[] = [];
  for await (const t of saver.list(cfg("run-a"))) ids.push(t.checkpoint.id);
  assert.deepEqual(ids, ["0002", "0001"]);
  const limited: string[] = [];
  for await (const t of saver.list(cfg("run-a"), { limit: 1 })) limited.push(t.checkpoint.id);
  assert.deepEqual(limited, ["0002"]);
  const loops: string[] = [];
  for await (const t of saver.list(cfg("run-a"), { filter: { source: "loop" } })) loops.push(t.checkpoint.id);
  assert.deepEqual(loops, ["0002"]);
});

test("graph checkpoints: pending writes are kept once, in order, and a thread can be deleted", async () => {
  const saver = new SqliteCheckpointer(new Db(":memory:"));
  const at = await saver.put(cfg("run-a"), cp("0001"), { source: "input", step: -1, parents: {} });
  await saver.putWrites(at, [["x", 1], ["y", 2]], "task-2", "b");
  await saver.putWrites(at, [["x", 0]], "task-1", "a");
  await saver.putWrites(at, [["x", 99]], "task-1", "a"); // the same write again (a replayed node): the first stays
  const t = await saver.getTuple(cfg("run-a"));
  assert.deepEqual(t?.pendingWrites, [["task-1", "x", 0], ["task-2", "x", 1], ["task-2", "y", 2]]);
  await saver.deleteThread("run-a");
  assert.equal(await saver.getTuple(cfg("run-a")), undefined);
});

test("a LangGraph graph pauses on interrupt(), survives a restart, and resumes on the stored checkpoint", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "graphcp-")), "op.db");
  const S = Annotation.Root({ asked: Annotation<number>(), decision: Annotation<string>(), done: Annotation<boolean>() });
  let asks = 0;
  let after = 0;
  const build = (db: Db) => new StateGraph(S)
    .addNode("ask", () => { asks++; return { asked: asks }; })
    .addNode("wait", () => { const d = interrupt({ question: "approve?" }) as string; return { decision: d }; })
    .addNode("finish", () => { after++; return { done: true }; })
    .addEdge(START, "ask").addEdge("ask", "wait").addEdge("wait", "finish").addEdge("finish", END)
    .compile({ checkpointer: new SqliteCheckpointer(db) });

  const db1 = new Db(path);
  const out = await build(db1).invoke({ asked: 0 }, cfg("run-1"));
  assert.ok("__interrupt__" in out, "the graph stops at the interrupt");
  db1.close(); // the process stops here

  const db2 = new Db(path); // a new process, the same file
  const done = await build(db2).invoke(new Command({ resume: "approved" }), cfg("run-1"));
  assert.equal(done.decision, "approved");
  assert.equal(done.done, true);
  assert.equal(asks, 1, "the node before the interrupt is not run again after the restart");
  assert.equal(after, 1);
  db2.close();
});
