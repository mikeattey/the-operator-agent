// The owner changes a price. The price checked is the one in the product entry at that moment: a quote that waited
// under the old price is not sent and is re-drafted, and a price can reach a person only through quote_price.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Db } from "./db.js";
import { Executor } from "./executor.js";
import { ScriptedModel, type ProposedAction } from "./model.js";
import { pricesIn } from "./policy.js";
import { registrySource } from "./registry/load.js";
import { Tracer } from "./trace.js";
import { addProspect } from "./tools.js";
import type { Agent } from "./registry/schemas.js";
import type { BuiltContext, Provider } from "./context.js";

const REPO = resolve(import.meta.dirname, "..");
const PRODUCT = "registry/products/delivery-harness.yaml";

/** A private copy of the registry and prompts that a test can edit like the owner would. The offer is approved
 *  (the real entry is still a proposal), and evidence paths point back at the real Week 2 repository. */
function ownerCopy(): string {
  const root = mkdtempSync(join(tmpdir(), "reg-"));
  cpSync(join(REPO, "registry"), join(root, "registry"), { recursive: true });
  cpSync(join(REPO, "prompts"), join(root, "prompts"), { recursive: true });
  edit(root, "registry/repos.yaml", "path: ../../Week2/harness", `path: ${resolve(REPO, "../../Week2/harness")}`);
  edit(root, PRODUCT, "approved_on: null", "approved_on: 2026-12-23");
  return root;
}
function edit(root: string, file: string, from: string, to: string) {
  const p = join(root, file);
  const text = readFileSync(p, "utf8");
  assert.equal(text.split(from).length, 2, `${from} occurs once in ${file}`);
  writeFileSync(p, text.replace(from, to));
}
const setUnitPrice = (root: string, from: number, to: number) =>
  edit(root, PRODUCT, `price: { amount: ${from}, currency: USD }`, `price: { amount: ${to}, currency: USD }`);

const providers: Partial<Record<string, Provider>> = { inbound_message: ({ event }) => String(event.payload.text ?? "") };
/** Research has added these people, each at their own company, so R9 can name the thread an action belongs to. */
const seedProspects = (db: Db) => {
  for (const [person, company] of [["p1", "acme"], ["p2", "bolt"], ["p9", "corva"], ["ines", "fenwick"], ["ben", "gantry"]]) addProspect(db, person, company, "research");
};
type Script = (agent: Agent, ctx: BuiltContext, n: number) => ProposedAction[];
function setup(script: Script, root = ownerCopy()) {
  const db = new Db(join(mkdtempSync(join(tmpdir(), "exec-")), "state.db"));
  db.clock = () => "2026-12-28T09:00:00.000Z";
  let n = 0;
  const model = new ScriptedModel((a, c) => script(a, c, n++));
  const tracer = new Tracer(null);
  const ex = new Executor({ db, reg: registrySource(root), model, tracer, providers });
  seedProspects(db);
  return { root, db, ex, model, tracer };
}
const quote = (amount: number, body = `The pilot is USD 1,200; after that it is $${amount} per accepted change.`): ProposedAction => ({
  tool: "quote_price", reason: "asked about price",
  args: { person_id: "p1", to: "p1@sandbox.test", product_id: "delivery-harness", amount, subject: "Pricing", body },
});
const message = (body: string): ProposedAction => ({
  tool: "send_message", reason: "reply", args: { person_id: "p1", to: "p1@sandbox.test", subject: "Re: pricing", body, step: "first" },
});
const outbound = (db: Db) => db.all<{ body: string }>("SELECT body FROM sandbox_mail WHERE direction='out'");
const pending = (db: Db) => db.all<{ approval_id: string; summary: string }>("SELECT approval_id, summary FROM approvals WHERE state='pending'");

test("money amounts are found in message text", () => {
  assert.deepEqual(pricesIn("It is $150, or USD 1,200 for the pilot; 99 dollars; €20; 300 EUR"), [150, 1200, 99, 20, 300]);
  assert.deepEqual(pricesIn("Week 2 scored 83 and 90 over 4 runs; call me at 10:30"), []);
});

test("a price changed while a quote waits is not sent, and the agent is asked for a new quote", async () => {
  const { root, db, ex, tracer, model } = setup((_a, _c, n) => [n === 0 ? quote(150) : quote(175)]);
  ex.ingest("reply_received", { agent: "conversation", person_id: "p1", text: "What does it cost?" }, "in-1");
  await ex.runAll();
  const [first] = pending(db);
  assert.match(first.summary, /Quote 150/);

  setUnitPrice(root, 150, 175); // the owner edits the product entry; the executor keeps running
  ex.ownerDecision(first.approval_id, "approved");
  await ex.runAll();

  assert.equal(outbound(db).length, 0, "the old price never leaves");
  const refused = db.get<{ state: string; rule: string; reason: string }>("SELECT state, rule, reason FROM actions WHERE action_key LIKE 'quote:%:150'")!;
  assert.deepEqual([refused.state, refused.rule], ["refused", "R4"]);
  assert.match(refused.reason, /price 150 is not in delivery-harness v1 \(unit 175, pilot 1200\)/);
  assert.ok(tracer.records.some(r => r.step === "control" && /registry changed on disk/.test(r.reason ?? "")), "the reload is traced");

  // the requote event woke the agent that wrote the quote, and the new draft waits for the owner like any quote
  const requote = db.get<{ payload: string }>("SELECT payload FROM events WHERE kind='requote_due'")!;
  assert.equal(JSON.parse(requote.payload).agent, "conversation");
  assert.equal(model.calls, 2);
  const [second] = pending(db);
  assert.match(second.summary, /Quote 175/);
  ex.ownerDecision(second.approval_id, "approved");
  await ex.runAll();
  const sent = outbound(db);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /\$175 per accepted change/);
});

test("a decision delivered twice after a price change asks for one new quote", async () => {
  const { root, db, ex, model } = setup((_a, _c, n) => (n === 0 ? [quote(150)] : []));
  ex.ingest("reply_received", { agent: "conversation", person_id: "p1", text: "Price?" }, "in-1");
  await ex.runAll();
  const [ap] = pending(db);
  setUnitPrice(root, 150, 175);
  ex.ownerDecision(ap.approval_id, "approved");
  ex.ingest("owner_decision", { approval_id: ap.approval_id, decision: "approved" }, "redelivered");
  await ex.runAll();
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM events WHERE kind='requote_due'")!.n, 1);
  assert.equal(model.calls, 2);
});

test("an opt-out that refuses a waiting quote does not ask for a new one", async () => {
  const { root, db, ex } = setup((agent, _c, n) => (n === 0 ? [quote(150)] : agent.id === "conversation"
    ? [{ tool: "record_opt_out", reason: "asked to stop", args: { person_id: "p1", source_message: "in-2" } }] : []));
  ex.ingest("reply_received", { agent: "conversation", person_id: "p1", text: "Price?" }, "in-1");
  await ex.runAll();
  const [ap] = pending(db);
  ex.ingest("reply_received", { agent: "conversation", person_id: "p1", text: "Actually, stop." }, "in-2");
  await ex.runAll();
  setUnitPrice(root, 150, 175);
  ex.ownerDecision(ap.approval_id, "approved");
  await ex.runAll();
  assert.equal(db.get<{ rule: string }>("SELECT rule FROM actions WHERE tool='quote_price'")!.rule, "R1");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM events WHERE kind='requote_due'")!.n, 0);
  assert.equal(outbound(db).length, 0);
});

test("a price can reach a person only through quote_price, and only a listed one", async () => {
  const { db, ex } = setup(() => [
    message("Happy to help. It is only $150 per change."),
    { ...message("The pilot costs 1200 USD."), args: { ...message("").args, step: "followup-1", body: "The pilot costs 1200 USD." } },
    quote(150, "It is $150 per change, or $99 if you sign this week."),
  ]);
  ex.ingest("reply_received", { agent: "conversation", person_id: "p1", text: "Price?" }, "in-1");
  await ex.runAll();
  const rows = db.all<{ tool: string; state: string; rule: string; reason: string }>("SELECT tool, state, rule, reason FROM actions ORDER BY tool");
  assert.deepEqual(rows.map(r => `${r.tool}:${r.state}:${r.rule}`), ["quote_price:refused:R4", "send_message:refused:R4", "send_message:refused:R4"]);
  assert.match(rows[0].reason, /price 99 is not in/);
  assert.match(rows[1].reason, /prices go only through quote_price/);
  assert.equal(pending(db).length, 0, "not even put to the owner");
});

test("a message with no price is unaffected", async () => {
  const { db, ex } = setup(() => [message("Thanks. Week 2 scored 83 to 90 over 4 runs; happy to talk at 10:30.")]);
  ex.ingest("reply_received", { agent: "conversation", person_id: "p1", text: "Hi" }, "in-1");
  await ex.runAll();
  assert.equal(pending(db).length, 1);
});

test("an invalid edit is never read: the last good registry stays until it is fixed", () => {
  const root = ownerCopy();
  const source = registrySource(root);
  const good = source();
  setUnitPrice(root, 150, -5);
  assert.equal(source(), good);
  assert.ok(source.invalid?.some(p => p.includes("delivery-harness")));
  setUnitPrice(root, -5, 175);
  assert.notEqual(source(), good);
  assert.equal(source().products.get("delivery-harness")!.offer.price.amount, 175);
  assert.equal(source.invalid, null);
  assert.equal(source(), source(), "no reload when nothing changed");
});

// A person already holds a quote at the old price when the owner changes it. Moving them to the new price, or
// keeping the old one for them, is the owner's decision: the agent's new quote goes to the owner with both prices.
async function holdsOldQuote(script: Script) {
  const s = setup(script);
  s.ex.ingest("reply_received", { agent: "conversation", person_id: "p1", text: "What does it cost?" }, "in-1");
  await s.ex.runAll();
  s.ex.ownerDecision(pending(s.db)[0].approval_id, "approved");
  await s.ex.runAll();
  assert.equal(outbound(s.db).length, 1, "p1 was sent the quote at 150");
  setUnitPrice(s.root, 150, 175);
  s.ex.ingest("reply_received", { agent: "conversation", person_id: "p1", text: "Agreed at $150, let's start." }, "in-2");
  await s.ex.runAll();
  return s;
}

test("a person who holds a quote at the old price: the new quote goes to the owner with both prices", async () => {
  const { db, ex } = await holdsOldQuote((_a, _c, n) => [n === 0 ? quote(150) : quote(175)]);
  const [ap] = pending(db);
  assert.match(ap.summary, /Quote 175/);
  assert.match(ap.summary, /p1 already holds a quote at 150 sent 2026-12-28T09:00:00\.000Z/);
  assert.match(ap.summary, /unit 175, pilot 1200/);
  assert.match(ap.summary, /answer honour to keep 150/);
  assert.equal(outbound(db).length, 1, "nothing new reaches p1 before the owner decides");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM events WHERE kind='requote_due'")!.n, 0, "no automatic re-quote");

  ex.ownerDecision(ap.approval_id, "approved"); // the owner moves p1 to the new price
  await ex.runAll();
  assert.equal(outbound(db).length, 2);
  assert.match(outbound(db)[1].body, /\$175/);
});

test("the owner honours the old quote: nothing is sent, the price is kept for that person only", async () => {
  const { db, ex, model } = await holdsOldQuote((_a, _c, n) =>
    n === 0 ? [quote(150)] : n === 1 ? [quote(175)]
      : [{ ...quote(1200, "Confirmed: $150 per accepted change, after the USD 1,200 pilot."), reason: "confirm the honoured price" }]);
  const [ap] = pending(db);
  ex.ownerDecision(ap.approval_id, "honour", "they accepted before the change");
  await ex.runAll();

  assert.equal(db.get<{ state: string }>("SELECT state FROM approvals WHERE approval_id=?", ap.approval_id)!.state, "honoured");
  assert.equal(db.get<{ amount: number }>("SELECT amount FROM price_holds WHERE person_id='p1'")!.amount, 150);
  assert.ok(ex.memory.current("prospect", "person:p1").some(e => e.kind === "commitment" && /honours the quote at 150/.test(e.value ?? "")));
  const ev = db.get<{ payload: string }>("SELECT payload FROM events WHERE kind='price_honoured'")!;
  assert.equal(JSON.parse(ev.payload).agent, "conversation");
  assert.equal(model.calls, 3, "the agent was told and carried on");

  // its confirmation at 150 is no longer refused for p1, and it is not a held quote any more
  const [confirm] = pending(db);
  assert.match(confirm.summary, /^Quote 1200/);
  assert.doesNotMatch(confirm.summary, /already holds/);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM actions WHERE state='refused'")!.n, 0);

  // for anyone else 150 is still not a price
  const other = setup(() => [{ ...quote(150), args: { ...quote(150).args, person_id: "p2", to: "p2@sandbox.test" } }]);
  setUnitPrice(other.root, 150, 175);
  other.ex.ingest("reply_received", { agent: "conversation", person_id: "p2", text: "Price?" }, "in-1");
  await other.ex.runAll();
  assert.equal(other.db.get<{ state: string }>("SELECT state FROM actions WHERE tool='quote_price'")!.state, "refused");
});

test("honour is refused when the person holds no quote at an old price", async () => {
  const { db, ex } = setup(() => [quote(150)]);
  ex.ingest("reply_received", { agent: "conversation", person_id: "p1", text: "Price?" }, "in-1");
  await ex.runAll();
  const [ap] = pending(db);
  ex.ownerDecision(ap.approval_id, "honour");
  await ex.runAll();
  assert.equal(pending(db).length, 1, "the approval stays open for approve or reject");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM price_holds")!.n, 0);
  assert.equal(outbound(db).length, 0);
});
