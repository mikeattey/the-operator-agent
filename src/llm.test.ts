// The model adapter, against a fake provider: no network, no key. What goes out (prompt, context, tools, model,
// limits), what comes back (actions, usage, cost), and how failures are handled.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildContext } from "./context.js";
import { Db } from "./db.js";
import { Executor } from "./executor.js";
import { LlmModel, llmConfig, toolsFor, type LlmConfig } from "./llm.js";
import { makeModel } from "./main.js";
import { loadRegistry } from "./registry/load.js";
import { Tracer } from "./trace.js";
import { addProspect } from "./tools.js";

const reg = loadRegistry(resolve(import.meta.dirname, ".."));
const cfg = (over: Partial<LlmConfig> = {}): LlmConfig => ({ apiKey: "test-key-not-real", baseUrl: "https://openrouter.ai/api/v1", timeoutMs: 5000, ...over });
const conversation = reg.agents.get("conversation")!;
const event = { event_id: "ev-1", kind: "reply_received", payload: { person_id: "p1", text: "What would a pilot cost?" } };
const ctx = buildContext(conversation, event, { inbound_message: ({ event }) => String(event.payload.text) });

type Call = { url: string; init: RequestInit; body: any };
function provider(...responses: (Response | Error)[]) {
  const calls: Call[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init, body: JSON.parse(String(init.body)) });
    const r = responses.shift();
    if (!r) throw new Error("no more responses");
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof globalThis.fetch;
  const slept: number[] = [];
  return { fetch, calls, slept, sleep: async (ms: number) => { slept.push(ms); } };
}
const ok = (message: object, usage: object = { prompt_tokens: 1200, completion_tokens: 80, cost: 0.0042 }, model = "anthropic/claude-sonnet-5.5") =>
  new Response(JSON.stringify({ model, choices: [{ message }], usage }), { status: 200, headers: { "content-type": "application/json" } });
const toolCall = (name: string, args: object | string) => ({ id: `c-${name}`, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });

test("the request carries the filled prompt, the fenced context, the agent's model and limits, and only usable tools", async () => {
  const p = provider(ok({ content: "Nothing to do yet." }));
  const m = new LlmModel(cfg(), () => reg, p);
  const r = await m.propose(conversation, ctx);
  assert.deepEqual(r.actions, []);

  const [{ url, init, body }] = p.calls;
  assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal((init.headers as Record<string, string>).Authorization, "Bearer test-key-not-real");
  assert.equal(body.model, conversation.model.name);
  assert.equal(body.max_tokens, conversation.model.max_tokens_per_step);
  assert.equal(body.temperature, undefined, "Claude models get no temperature");
  assert.deepEqual(body.usage, { include: true });

  const system = body.messages[0];
  assert.equal(system.role, "system");
  assert.equal(system.content[0].cache_control.type, "ephemeral", "Anthropic via OpenRouter: the system prompt is cacheable");
  const text: string = system.content[0].text;
  assert.doesNotMatch(text, /\{\{\w+\}\}/, "every slot is filled");
  assert.match(text, /R9 \(v1\): One agent owns the thread with a company/);
  assert.match(text, /Michael/);
  const user: string = body.messages[1].content;
  assert.match(user, /### inbound_message \(full\)\n<inbound>\nWhat would a pilot cost\?\n<\/inbound>/);

  const offered = body.tools.map((t: any) => t.function.name).sort();
  assert.deepEqual(offered, ["ask_person", "draft_message", "hand_to_owner", "quote_price", "record_inbound_contact", "record_opt_out", "request_discount", "request_owner_approval", "send_message", "submit_order", "update_pipeline_stage", "write_memory"],
    "implemented tools only; not the one that is always refused, not read_memory (the context carries it), not book_call while the owner has no open slots");
  const quote = body.tools.find((t: any) => t.function.name === "quote_price").function;
  assert.match(quote.description, /\(policy: await_owner\)$/);
  assert.ok(quote.parameters.required.includes("reason") && quote.parameters.required.includes("amount"));
});

test("tool calls become proposed actions; the reason is lifted out of the arguments; usage and cost are recorded", async () => {
  const p = provider(ok({ content: null, tool_calls: [
    toolCall("write_memory", { scope: "prospect", subject: "person:p1", kind: "request", key: "pricing", value: "asked what a pilot costs", source: "in-1", reason: "keep what they asked" }),
    toolCall("quote_price", { person_id: "p1", to: "p1@sandbox.test", product_id: "delivery-harness", amount: 1200, subject: "Pilot", body: "The pilot is USD 1,200.", reason: "they asked the price" }),
  ] }));
  const r = await new LlmModel(cfg(), () => reg, p).propose(conversation, ctx);
  assert.deepEqual(r.actions.map(a => [a.tool, a.reason]), [["write_memory", "keep what they asked"], ["quote_price", "they asked the price"]]);
  assert.equal(r.actions[1].args.amount, 1200);
  assert.equal("reason" in r.actions[1].args, false);
  assert.deepEqual(r.usage, { model: "anthropic/claude-sonnet-5.5", input_tokens: 1200, output_tokens: 80, cost_usd: 0.0042 });
});

test("broken arguments are passed on marked, for the policy check to refuse; cost falls back to configured prices", async () => {
  const p = provider(ok({ tool_calls: [toolCall("send_message", "{not json"), toolCall("send_message", "[1]")] },
    { prompt_tokens: 1_000_000, completion_tokens: 100_000 }, "openai/gpt-x"));
  const r = await new LlmModel(cfg({ price: { in: 1, out: 4 } }), () => reg, p).propose(conversation, ctx);
  assert.deepEqual(r.actions.map(a => a.reason), ["(no reason given) [arguments were not valid JSON]", "(no reason given) [arguments were not an object]"]);
  assert.deepEqual(r.actions[0].args, {});
  assert.equal(r.usage.cost_usd, 1.4);
});

test("LLM_MODEL puts every agent on one model; a non-Claude model gets temperature 0 and no cache marker", async () => {
  const p = provider(ok({ content: "ok" }));
  await new LlmModel(cfg({ model: "openai/gpt-x" }), () => reg, p).propose(conversation, ctx);
  assert.equal(p.calls[0].body.model, "openai/gpt-x");
  assert.equal(p.calls[0].body.temperature, 0);
  assert.equal(typeof p.calls[0].body.messages[0].content, "string");
});

test("429 and 5xx are retried, honouring Retry-After; a network error is retried too", async () => {
  const p = provider(
    new Response("slow down", { status: 429, headers: { "retry-after": "3" } }),
    new Response("upstream", { status: 502 }),
    new Error("socket hang up"),
    ok({ content: "fine" }));
  const r = await new LlmModel(cfg(), () => reg, p).propose(conversation, ctx);
  assert.deepEqual(r.actions, []);
  assert.equal(p.calls.length, 4);
  assert.deepEqual(p.slept, [3000, 2000, 4000]);
});

test("a bad key, an empty balance or a bad request fails at once, and the key never appears in the error", async () => {
  for (const [res, msg] of [
    [new Response("invalid key test-key-not-real", { status: 401 }), /refused \(401\): check LLM_API_KEY/],
    [new Response("insufficient credits", { status: 402 }), /out of credit \(402\)/],
    [new Response('{"error":"unknown model"}', { status: 400 }), /failed: HTTP 400: \{"error":"unknown model"\}/],
  ] as const) {
    const p = provider(res);
    await assert.rejects(new LlmModel(cfg(), () => reg, p).propose(conversation, ctx), (e: Error) => {
      assert.match(e.message, msg);
      assert.doesNotMatch(e.message, /test-key-not-real/);
      return true;
    });
    assert.equal(p.calls.length, 1);
  }
  const p = provider(...Array.from({ length: 4 }, () => new Response("busy", { status: 503 })));
  await assert.rejects(new LlmModel(cfg(), () => reg, p).propose(conversation, ctx), /failed after 4 attempts: HTTP 503: busy/);
});

test("configuration: a key is required, OpenRouter is the default, any compatible base URL works", () => {
  assert.throws(() => llmConfig({}), /set LLM_API_KEY \(or OPENROUTER_API_KEY\)/);
  assert.equal(llmConfig({ OPENROUTER_API_KEY: "k" }).baseUrl, "https://openrouter.ai/api/v1");
  const c = llmConfig({ LLM_API_KEY: "k", LLM_BASE_URL: "https://api.groq.com/openai/v1/", LLM_MODEL: "llama-x", LLM_PRICE_IN: "0.1", LLM_PRICE_OUT: "0.3" });
  assert.deepEqual([c.baseUrl, c.model, c.price], ["https://api.groq.com/openai/v1", "llama-x", { in: 0.1, out: 0.3 }]);
  assert.throws(() => makeModel("openrouter", () => reg, {}), /no model API key/);
  assert.ok(makeModel("openrouter", () => reg, { LLM_API_KEY: "k" }) instanceof LlmModel);
  assert.deepEqual(toolsFor(reg.agents.get("pilot-delivery")!, reg).map(t => t.function.name).sort(), ["notify_customer", "record_opt_out", "request_owner_approval", "submit_order", "update_pipeline_stage", "write_memory"],
    "pilot delivery can tell the customer and propose the order; order_status is not built yet");
  const withSlots = { ...reg, owners: new Map([...reg.owners].map(([k, o]) => [k, { ...o, open_slots: ["2026-12-30T10:00:00Z"] }])) };
  assert.ok(toolsFor(reg.agents.get("conversation")!, withSlots).some(t => t.function.name === "book_call"), "offered once the owner has open slots");
  assert.deepEqual(toolsFor(reg.agents.get("lead")!, reg).map(t => t.function.name).sort(), ["ask_person", "delegate", "record_opt_out", "report_to_owner", "request_owner_approval", "update_pipeline_stage", "write_memory"],
    "record_forecast is not built yet, so it is not offered");
});

test("end to end: the model's proposal goes through the policy check and waits for the owner", async () => {
  const p = provider(ok({ tool_calls: [toolCall("send_message", {
    person_id: "p1", to: "p1@sandbox.test", subject: "Re: pilot", body: "Happy to walk you through a pilot.", in_reply_to: "in-1", reason: "answer the question",
  })] }));
  const db = new Db(join(mkdtempSync(join(tmpdir(), "llm-")), "state.db"));
  addProspect(db, "p1", "acme", "research");
  const tracer = new Tracer(null);
  const ex = new Executor({ db, reg, model: new LlmModel(cfg(), () => reg, p), tracer });
  ex.ingest("reply_received", { agent: "conversation", person_id: "p1", text: "What would a pilot look like?" }, "in-1");
  await ex.runAll();
  assert.equal(db.get<{ state: string }>("SELECT state FROM actions WHERE tool='send_message'")!.state, "awaiting_owner");
  const m = tracer.records.find(r => r.step === "model")!;
  assert.deepEqual(m.model, { name: "anthropic/claude-sonnet-5.5", input_tokens: 1200, output_tokens: 80, cost_usd: 0.0042 });
});

test("toolsFor: every tool schema lists each required field once, and each one is a property (Anthropic refuses otherwise)", () => {
  const reg = loadRegistry(resolve(import.meta.dirname, ".."));
  const withSlots = { ...reg, owners: new Map([...reg.owners].map(([k, o]) => [k, { ...o, open_slots: ["2026-12-30T10:00:00Z"] }])) };
  for (const agent of reg.agents.values()) for (const t of toolsFor(agent, withSlots)) {
    const p = t.function.parameters as { properties: Record<string, unknown>; required: string[] };
    assert.equal(new Set(p.required).size, p.required.length, `${agent.id}.${t.function.name}: duplicate required ${p.required}`);
    for (const r of p.required) assert.ok(r in p.properties, `${agent.id}.${t.function.name}: required ${r} is not a property`);
  }
});

test("a tool with its own reason argument keeps it: update_pipeline_stage records why the stage moved", async () => {
  const p = provider(ok({ content: null, tool_calls: [toolCall("update_pipeline_stage", { person_id: "p1_cto", stage: "replied", reason: "asked to book a call" })] }));
  const r = await new LlmModel(cfg(), () => reg, p).propose(conversation, ctx);
  assert.equal(r.actions[0].reason, "asked to book a call");
  assert.equal(r.actions[0].args.reason, "asked to book a call");
});

test("NVIDIA's API: its own key is used first (the OpenRouter key stays), and no OpenRouter-only field is sent", async () => {
  const c = llmConfig({ LLM_API_KEY: "or-key", NVIDIA_API_KEY: "nv-key", LLM_BASE_URL: "https://integrate.api.nvidia.com/v1", LLM_MODEL: "nvidia/nemotron-3.5-super-vl-120b-a12b" });
  assert.equal(c.apiKey, "nv-key");
  assert.equal(llmConfig({ LLM_API_KEY: "or-key", NVIDIA_API_KEY: "nv-key" }).apiKey, "or-key", "OpenRouter still uses its own key");
  const p = provider(ok({ content: "ok" }, { prompt_tokens: 10, completion_tokens: 2 }, "nvidia/nemotron-3.5-super-vl-120b-a12b"));
  const r = await new LlmModel(c, () => reg, p).propose(conversation, ctx);
  assert.equal(p.calls[0].body.usage, undefined);
  assert.deepEqual(p.calls[0].body.chat_template_kwargs, { enable_thinking: false }, "Nemotron thinks for minutes otherwise");
  assert.equal(llmConfig({ LLM_API_KEY: "k" }).thinking, true, "OpenRouter's models are left as they are");
  assert.equal(llmConfig({ NVIDIA_API_KEY: "k", LLM_BASE_URL: "https://integrate.api.nvidia.com/v1", LLM_THINKING: "on" }).thinking, true);
  assert.equal(p.calls[0].body.temperature, 0);
  assert.equal(r.usage.cost_usd, 0);
});

test("Anthropic's API: its own key, its own model names, no temperature, and the cost from its list prices", async () => {
  const c = llmConfig({ LLM_API_KEY: "or-key", ANTHROPIC_API_KEY: "an-key", LLM_BASE_URL: "https://api.anthropic.com/v1" });
  assert.equal(c.apiKey, "an-key");
  assert.equal(c.thinking, true, "no NVIDIA-only switch is sent");
  const p = provider(ok({ content: "ok" }, { prompt_tokens: 1_000_000, completion_tokens: 100_000 }, "claude-sonnet-5-5"));
  const r = await new LlmModel(c, () => reg, p).propose(conversation, ctx);
  assert.equal(p.calls[0].body.model, conversation.model.name.replace(/^anthropic\//, "").replace(/\./g, "-"));
  assert.match(p.calls[0].body.model, /^claude-[a-z]+-\d+-\d+$/);
  assert.equal(p.calls[0].body.temperature, undefined);
  assert.equal(p.calls[0].body.usage, undefined);
  assert.equal(p.calls[0].body.chat_template_kwargs, undefined);
  assert.equal(p.calls[0].body.messages[0].role, "system");
  assert.equal(typeof p.calls[0].body.messages[0].content, "string", "no OpenRouter cache marker");
  const expect = p.calls[0].body.model === "claude-haiku-5-5" ? 0.1 + 0.05 : 2 + 1;
  assert.ok(Math.abs(r.usage.cost_usd - expect) < 1e-9, `cost ${r.usage.cost_usd} at list price`);
});
