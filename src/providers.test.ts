// The context an agent sees for a market mail: the text, who sent it, and the run's goal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildContext } from "./context.js";
import { Db } from "./db.js";
import { mailToReply } from "./door.js";
import { Memory } from "./memory.js";
import { defaultProviders } from "./providers.js";
import { loadRegistry } from "./registry/load.js";

test("providers: a market mail reaches the conversation agent with its text and sender, and the lead sees the goal", () => {
  const db = new Db(join(mkdtempSync(join(tmpdir(), "prov-")), "state.db"));
  const reg = loadRegistry(resolve(import.meta.dirname, ".."));
  db.run("INSERT INTO sessions (run_id, client_name, goal, brief, products, started_at) VALUES (?,?,?,?,?,?)",
    "r1", "Verified Delivery Sandbox", JSON.stringify({ text: "Close P1 cleanly", measure: "Practice pass." }), "Rehearse", JSON.stringify(["product-a"]), db.now());
  const providers = defaultProviders(db, new Memory(db), () => reg);
  const payload = mailToReply({ body: "Ready to book a call and order Product A pilot for week-2.", lead_id: "p1", subject: "Pilot ready", from_person: "p1_cto" });
  assert.equal(payload.person_id, "p1_cto");
  assert.equal(payload.company_id, "p1");
  const conv = buildContext(reg.agents.get("conversation")!, { event_id: "e1", kind: "reply_received", payload }, providers);
  const inbound = conv.sections.find(s => s.source === "inbound_message")!.text;
  assert.match(inbound, /Ready to book a call/);
  assert.match(inbound, /person_id: p1_cto/);
  const lead = buildContext(reg.agents.get("lead")!, { event_id: "e2", kind: "goal_set", payload: { agent: "lead", text: "Close P1 cleanly" } }, providers);
  assert.match(lead.sections.find(s => s.source === "goal_status")!.text, /Close P1 cleanly \(measure: Practice pass\.\)/);
  assert.ok(!lead.missing.includes("goal_status") && !lead.missing.includes("pipeline_summary"));
  db.close();
});
