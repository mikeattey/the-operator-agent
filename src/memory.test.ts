import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Db } from "./db.js";
import { Executor } from "./executor.js";
import { Memory, ScopeError } from "./memory.js";
import { ScriptedModel, type ProposedAction } from "./model.js";
import { loadRegistry } from "./registry/load.js";
import { Tracer } from "./trace.js";
import type { BuiltContext } from "./context.js";

const reg = loadRegistry(resolve(import.meta.dirname, ".."));
function fresh() {
  const db = new Db(":memory:");
  let t = Date.parse("2026-12-28T09:00:00Z");
  db.clock = () => new Date(t).toISOString();
  return { db, mem: new Memory(db), tick: (h: number) => { t += h * 3_600_000; } };
}
const fact = (value: string, source: string) =>
  ({ scope: "prospect" as const, subject: "person:maya", kind: "fact" as const, key: "budget", value, source, written_by: "conversation" });

test("a later entry replaces an earlier one, and both stay in the history", () => {
  const { mem, tick } = fresh();
  const first = mem.write(fact("about 1k a month", "in-1"));
  tick(48);
  const second = mem.write(fact("3k a month after new funding", "in-9"));
  assert.deepEqual(mem.current("prospect", "person:maya").map(e => e.value), ["3k a month after new funding"]);
  const h = mem.history("prospect", "person:maya", "budget");
  assert.deepEqual(h.map(e => e.status), ["replaced", "active"]);
  assert.equal(h[0].replaced_by, second.entry_id);
  assert.equal(second.replaces, first.entry_id);
});

test("every entry records its source, time and writer", () => {
  const { mem } = fresh();
  const e = mem.write(fact("about 1k a month", "in-1"));
  assert.equal(e.source, "in-1");
  assert.equal(e.written_by, "conversation");
  assert.equal(e.recorded_at, "2026-12-28T09:00:00.000Z");
  assert.throws(() => mem.write(fact("x", " ")), /needs a source/);
});

test("the same write retried is one entry", () => {
  const { mem } = fresh();
  const a = mem.write(fact("about 1k a month", "in-1"));
  const b = mem.write(fact("about 1k a month", "in-1"));
  assert.equal(a.entry_id, b.entry_id);
  assert.equal(mem.history("prospect", "person:maya", "budget").length, 1);
});

test("forgetting erases content, keeps a tombstone, and an opt-out still holds", () => {
  const { db, mem } = fresh();
  mem.write(fact("about 1k a month", "in-1"));
  mem.write({ ...fact("CTO, decides alone", "in-2"), key: "role" });
  db.run("INSERT INTO opt_outs VALUES (?,?,?)", "maya", "in-3", db.now());
  assert.equal(mem.forget({ subject: "person:maya" }, "asked to be forgotten", "owner"), 2);
  const rows = db.all<{ value: string | null; status: string; forgotten_reason: string }>("SELECT value, status, forgotten_reason FROM memory");
  assert.ok(rows.every(r => r.value === null && r.status === "forgotten"));
  assert.match(rows[0].forgotten_reason, /asked to be forgotten \(requested by owner\)/);
  assert.deepEqual(mem.current("prospect", "person:maya"), []);
  assert.match(mem.prospectFile("maya"), /OPTED OUT/);
  assert.doesNotMatch(mem.prospectFile("maya"), /1k|CTO/);
});

test("prices are not kept in prospect or work memory", () => {
  const { mem } = fresh();
  assert.throws(() => mem.write({ ...fact("we quoted $1,200 for the pilot", "run-1"), scope: "work", subject: "person:maya", key: "quote" }), /read from the product registry/);
});

test("open commitments come first in the prospect file and survive any number of later entries", () => {
  const { mem, tick } = fresh();
  const c = mem.write({ scope: "work", subject: "person:maya", kind: "commitment", key: "send-security-notes", value: "send how approvals are enforced by Friday", source: "out-12", written_by: "conversation" });
  for (let i = 0; i < 40; i++) { tick(1); mem.write({ ...fact(`note ${i}`, `in-${i}`), key: `note-${i}` }); }
  const file = mem.prospectFile("maya");
  assert.ok(file.indexOf("Open commitments") < file.indexOf("What we know"), "commitments before facts, so a size cut drops facts first");
  assert.match(file, /send how approvals are enforced by Friday/);
  mem.closeCommitment(c.entry_id, "kept", "out-20", "conversation");
  assert.equal(mem.openCommitments("person:maya").length, 0);
  assert.match(mem.history("work", "person:maya", "send-security-notes").at(-1)!.value!, /^kept: /);
});

test("an agent may only read and write the scopes its registry entry allows", () => {
  const { mem } = fresh();
  const research = mem.for(reg.agents.get("research")!);   // reads prospect+business, writes prospect
  research.write({ scope: "prospect", subject: "company:fenwick", kind: "fact", key: "fit", value: "40-ticket backlog", source: "market-dir" });
  assert.throws(() => research.write({ scope: "work", subject: "work", kind: "event", key: "x", value: "y", source: "s" }), ScopeError);
  assert.throws(() => research.current("work", "work"), ScopeError);
});

test("a snapshot writes every entry, tombstones included", () => {
  const { mem } = fresh();
  mem.write(fact("about 1k a month", "in-1"));
  mem.write({ ...fact("gone", "in-2"), key: "secret" });
  mem.forget({ entry_id: mem.current("prospect", "person:maya").find(e => e.key === "secret")!.entry_id }, "asked", "owner");
  const path = join(mkdtempSync(join(tmpdir(), "mem-")), "memory/week-1.json");
  assert.equal(mem.snapshot(path), 2);
  const snap = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(snap.entries.filter((e: { status: string }) => e.status === "forgotten").length, 1);
  assert.ok(!readFileSync(path, "utf8").includes("gone"));
});

test("agents write memory through the executor, and the next agent's context is built from it", async () => {
  const db = new Db(":memory:");
  db.clock = () => "2026-12-28T09:00:00.000Z";
  let seen: BuiltContext | undefined;
  const script = (agentId: string, ctx: BuiltContext): ProposedAction[] => {
    if (agentId === "conversation") return [
      { tool: "write_memory", reason: "she told us her budget", args: { scope: "prospect", subject: "person:maya", kind: "fact", key: "budget", value: "about 1k a month", source: "in-1" } },
      { tool: "write_memory", reason: "not allowed: business scope", args: { scope: "business", subject: "business", kind: "lesson", key: "x", value: "y", source: "in-1" } },
    ];
    seen = ctx;
    return [];
  };
  const ex = new Executor({ db, reg, model: new ScriptedModel((a, c) => script(a.id, c)), tracer: new Tracer(null) });
  ex.ingest("reply_received", { agent: "conversation", person_id: "maya" }, "in-1");
  ex.ingest("followup_due", { agent: "outreach", person_id: "maya" }, "fu-1");
  await ex.runAll();
  const prospect = seen!.sections.find(s => s.source === "prospect_file")!.text;
  assert.match(prospect, /budget: about 1k a month \(source in-1/);
  const states = db.all<{ state: string; result: string }>("SELECT state, result FROM actions WHERE tool='write_memory' ORDER BY created_at, action_key");
  assert.deepEqual(states.map(s => s.state).sort(), ["done", "failed"]);
  assert.ok(states.some(s => /may not write business memory/.test(s.result)));
});
