// A model adapter for any OpenAI-compatible chat completions API: OpenRouter by default, or any provider that
// speaks the same protocol (set LLM_BASE_URL). One call per agent turn: the agent's prompt and context go in, its
// proposed actions come back as tool calls. The adapter never acts; every proposal goes through the policy check.
//
// Config (environment, usually .env, which is never committed):
//   LLM_API_KEY (or OPENROUTER_API_KEY)  required (with NVIDIA's API, NVIDIA_API_KEY is used first, so the
//                                        OpenRouter key can stay in .env unchanged; with Anthropic's API,
//                                        ANTHROPIC_API_KEY, the same way)
//   LLM_BASE_URL                         default https://openrouter.ai/api/v1
//   LLM_MODEL                            optional: one model for every agent (e.g. a cheap one while testing);
//                                        otherwise each agent's registry entry names its model
//   LLM_PRICE_IN, LLM_PRICE_OUT          optional, $ per million tokens, when the provider does not report cost
//   LLM_TIMEOUT_MS                       default 60000
//   LLM_THINKING                         on | off; default off on NVIDIA's API, where Nemotron otherwise thinks for
//                                        thousands of tokens first (a reply took 172 s; with thinking off about 2 s)
//
// Adapted from the Week 2 harness client (Week2/harness/src/llm.ts): temperature left out for Claude models,
// a cache breakpoint on the system prompt for Anthropic models behind OpenRouter, retry on 429/5xx with
// Retry-After, no retry on a bad key or an empty balance.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BuiltContext } from "./context.js";
import type { Model, ModelResult, ProposedAction } from "./model.js";
import type { Registry } from "./registry/load.js";
import type { Agent } from "./registry/schemas.js";
import { TOOLS, type ToolImpl } from "./tools.js";
import { effectiveTier } from "./registry/load.js";
import { TOOL_CATALOG } from "./registry/tools.js";

export interface LlmConfig {
  apiKey: string;
  baseUrl: string;
  model?: string;
  price?: { in: number; out: number };
  timeoutMs: number;
  thinking?: boolean;
}

export function llmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  const baseUrl = (env.LLM_BASE_URL ?? "https://openrouter.ai/api/v1").replace(/\/+$/, "");
  const own = /nvidia\.com/.test(baseUrl) ? env.NVIDIA_API_KEY : /anthropic\.com/.test(baseUrl) ? env.ANTHROPIC_API_KEY : undefined;
  const apiKey = own ?? env.LLM_API_KEY ?? env.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error("no model API key: set LLM_API_KEY (or OPENROUTER_API_KEY) in .env");
  const pin = Number(env.LLM_PRICE_IN), pout = Number(env.LLM_PRICE_OUT);
  return {
    apiKey,
    baseUrl,
    model: env.LLM_MODEL || undefined,
    price: env.LLM_PRICE_IN && Number.isFinite(pin) && Number.isFinite(pout) ? { in: pin, out: pout } : undefined,
    timeoutMs: Number(env.LLM_TIMEOUT_MS ?? 60_000),
    thinking: env.LLM_THINKING ? env.LLM_THINKING === "on" : !/nvidia\.com/.test(baseUrl),
  };
}

type Msg = { role: "system" | "user"; content: string | { type: "text"; text: string; cache_control?: { type: "ephemeral" } }[] };
type ToolDef = { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } };

/** The agent's instructions with its slots filled from the registry, followed by its skills. */
export function systemPrompt(agent: Agent, reg: Registry): string {
  const owner = [...reg.owners.values()][0];
  const rules = reg.rules.map(r => `${r.id} (v${r.version}): ${r.text}`).join("\n");
  const slots: Record<string, string> = {
    agent_role: agent.role, agent_goal: agent.goal, owner_name: owner?.name ?? "the owner", owner_rules: rules,
  };
  let text = readFileSync(join(reg.root, "prompts", agent.instructions), "utf8")
    .replace(/\{\{(\w+)\}\}/g, (m, k: string) => slots[k] ?? m);
  for (const s of agent.skills ?? []) {
    const p = join(reg.root, s);
    if (existsSync(p)) text += `\n\n${readFileSync(p, "utf8").trim()}`;
  }
  if (owner) text += `\n\nOwner's voice: ${owner.voice.tone}. Sign off: ${owner.voice.sign_off}.${owner.voice.avoid.length ? ` Avoid: ${owner.voice.avoid.join("; ")}.` : ""}`;
  return text;
}

/** The context the recipe built, one section per source, then the ask. */
export function userMessage(ctx: BuiltContext): string {
  const parts = ctx.sections.map(s => `### ${s.source} (${s.form}${s.truncated ? ", cut to budget" : ""})\n${s.text}`);
  return `${parts.join("\n\n")}\n\n---\nPropose the actions to take now, as tool calls, in the order they should happen. ` +
    `Give each a short reason. If nothing should be done, answer in one sentence without a tool call.`;
}

/** The tools offered to the model: the agent's tools that exist in code and that its policy does not always
 *  refuse. Offering a tool that can only be refused wastes the model's attention and invites the attempt. */
export function toolsFor(agent: Agent, reg: Registry, tools: Record<string, ToolImpl> = TOOLS): ToolDef[] {
  return agent.tools
    .filter(t => tools[t.name]?.params && effectiveTier(reg, agent.id, t.name) !== "never")
    .filter(t => t.name !== "book_call" || ([...reg.owners.values()][0]?.open_slots.length ?? 0) > 0) // R14: no open slots, nothing to book
    .map(t => {
      const params = tools[t.name].params as { properties?: Record<string, unknown>; required?: string[] };
      return {
        type: "function" as const,
        function: {
          name: t.name,
          description: `${describe(t.name)} (policy: ${effectiveTier(reg, agent.id, t.name)})`,
          parameters: {
            ...params,
            // A tool may have its own reason field; keep it, and list reason once: Anthropic refuses duplicate required names.
            properties: { reason: { type: "string", description: "why you propose this, in one sentence" }, ...params.properties },
            required: [...new Set([...(params.required ?? []), "reason"])],
          },
        },
      };
    });
}
const describe = (tool: string): string => TOOL_CATALOG[tool]?.description ?? tool;

/** The registry names models as OpenRouter does (anthropic/claude-sonnet-5.5); Anthropic's own API (its OpenAI-compatible
 *  endpoint) wants claude-sonnet-5-5. Other providers get the name as written. */
export function modelFor(baseUrl: string, model: string): string {
  return /anthropic\.com/.test(baseUrl) ? model.replace(/^anthropic\//, "").replace(/\./g, "-") : model;
}

/** $ per million tokens for Anthropic's models, which its API does not report per call: without them the spend caps
 *  (R12) would count every call as free. Other providers report cost (OpenRouter) or are free (NVIDIA's trial). */
const ANTHROPIC_PRICES: Record<string, { in: number; out: number }> = {
  "claude-haiku-5-5": { in: 0.1, out: 0.5 }, "claude-sonnet-5-5": { in: 2, out: 10 }, "claude-sonnet-5-6": { in: 2, out: 10 },
  "claude-opus-5-5": { in: 4, out: 20 }, "claude-opus-5-6": { in: 4, out: 20 },
};
export function listPrice(baseUrl: string, model: string): { in: number; out: number } | undefined {
  return /anthropic\.com/.test(baseUrl) ? ANTHROPIC_PRICES[model] : undefined;
}

/** Claude models reject a non-default temperature; everyone else gets 0 for repeatable answers. */
const temperatureFor = (model: string): number | undefined => (/^anthropic\/|claude/i.test(model) ? undefined : 0);

/** For an Anthropic model behind OpenRouter the system prompt carries a cache breakpoint (cache reads cost a tenth). */
function withCache(baseUrl: string, model: string, messages: Msg[]): Msg[] {
  if (!/openrouter\.ai/.test(baseUrl) || !/^anthropic\//.test(model)) return messages;
  return messages.map(m => m.role === "system" && typeof m.content === "string"
    ? { ...m, content: [{ type: "text", text: m.content, cache_control: { type: "ephemeral" } }] } : m);
}

const outOfCredit = (status: number, body: string) =>
  status === 402 || /credit balance is too low|insufficient (credits|funds|balance)|exceeded your (weekly |monthly )?(limit|quota)/i.test(body);

export class LlmModel implements Model {
  calls = 0;
  constructor(
    private cfg: LlmConfig,
    private reg: () => Registry,
    private deps: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void>; maxAttempts?: number } = {},
  ) {}

  async propose(agent: Agent, context: BuiltContext): Promise<ModelResult> {
    const reg = this.reg();
    const model = modelFor(this.cfg.baseUrl, this.cfg.model ?? agent.model.name);
    const tools = toolsFor(agent, reg);
    const body = {
      model,
      messages: withCache(this.cfg.baseUrl, model, [
        { role: "system", content: systemPrompt(agent, reg) },
        { role: "user", content: userMessage(context) },
      ]),
      tools: tools.length ? tools : undefined,
      tool_choice: tools.length ? "auto" : undefined,
      temperature: temperatureFor(model),
      max_tokens: agent.model.max_tokens_per_step,
      // OpenRouter reports the cost of the call; other providers may refuse a field they do not know
      usage: /openrouter\.ai/.test(this.cfg.baseUrl) ? { include: true } : undefined,
      // NVIDIA's API (and other vLLM-style servers) turn a reasoning model's thinking off this way
      chat_template_kwargs: this.cfg.thinking === false ? { enable_thinking: false } : undefined,
    };
    const data = await this.post(body, agent.id);
    this.calls++;
    const msg = data.choices?.[0]?.message ?? {};
    const actions: ProposedAction[] = (msg.tool_calls ?? []).map((c: { function?: { name?: string; arguments?: string } }) => {
      const name = String(c.function?.name ?? "");
      let args: Record<string, unknown> = {};
      let note = "";
      try {
        const parsed = JSON.parse(c.function?.arguments || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
        else note = " [arguments were not an object]";
      } catch { note = " [arguments were not valid JSON]"; }
      const { reason, ...rest } = args;
      // a tool with its own reason argument (update_pipeline_stage, hand_to_owner) keeps it: it is the record's reason
      const ownReason = !!(TOOLS[name]?.params as { properties?: Record<string, unknown> } | undefined)?.properties?.reason;
      return { tool: name, args: ownReason ? args : rest, reason: `${typeof reason === "string" && reason ? reason : "(no reason given)"}${note}` };
    });
    const u = data.usage ?? {};
    const input = Number(u.prompt_tokens ?? 0), output = Number(u.completion_tokens ?? 0);
    const price = this.cfg.price ?? listPrice(this.cfg.baseUrl, model);
    const cost = typeof u.cost === "number" ? u.cost
      : price ? (input * price.in + output * price.out) / 1e6 : 0;
    const text = typeof msg.content === "string" ? msg.content.slice(0, 1500) : undefined;
    const finish = data.choices?.[0]?.finish_reason ? String(data.choices[0].finish_reason) : undefined;
    return { actions, usage: { model: String(data.model ?? model), input_tokens: input, output_tokens: output, cost_usd: cost }, text, finish };
  }

  /** POST with retries on 429, 5xx and network errors; a bad key, a missing model or an empty balance fails at once.
   *  Error messages carry the status and the start of the body, never the key. */
  private async post(body: unknown, label: string): Promise<any> {
    const doFetch = this.deps.fetch ?? fetch;
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)));
    const max = this.deps.maxAttempts ?? 4;
    let last = "";
    for (let attempt = 1; attempt <= max; attempt++) {
      let res: Response;
      try {
        res = await doFetch(`${this.cfg.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.cfg.apiKey}`, "X-Title": "operator-agent" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.cfg.timeoutMs),
        });
      } catch (e) {
        last = `network: ${(e as Error).message}`;
        if (attempt < max) await sleep(1000 * 2 ** (attempt - 1));
        continue;
      }
      if (res.ok) return res.json();
      const text = (await res.text().catch(() => "")).slice(0, 300);
      last = `HTTP ${res.status}: ${text}`;
      if (res.status === 401 || res.status === 403) throw new Error(`model call for ${label} refused (${res.status}): check LLM_API_KEY`);
      if (outOfCredit(res.status, text)) throw new Error(`model call for ${label} failed: the provider account is out of credit (${res.status})`);
      if (res.status !== 429 && res.status < 500) throw new Error(`model call for ${label} failed: ${last}`);
      const ra = res.headers.get("retry-after");
      if (attempt < max) await sleep(ra !== null && Number.isFinite(Number(ra)) ? Number(ra) * 1000 : 1000 * 2 ** (attempt - 1));
    }
    throw new Error(`model call for ${label} failed after ${max} attempts: ${last}`);
  }
}
