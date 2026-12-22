// Context assembly: builds each agent's context from the context recipe in its registry entry.
// Each source is fetched by a provider, cut to its size budget, and measured. Anything not in the recipe never
// enters. Inbound text is wrapped as quoted data.
import { createHash } from "node:crypto";
import type { Agent } from "./registry/schemas.js";

export interface Event { event_id: string; kind: string; payload: Record<string, unknown> }

/** A provider returns the text for one context source, for this agent and event. */
export type Provider = (args: { agent: Agent; event: Event; filter?: string; form: string }) => string;

export interface BuiltContext {
  sections: { source: string; form: string; tokens: number; truncated: boolean; text: string }[];
  total_tokens: number;
  budget_tokens: number;
  hash: string;
  missing: string[]; // sources in the recipe with no provider yet
}

/** Rough token count (about 4 characters a token). Recorded with every trace, so budgets can be measured. */
export const estimateTokens = (s: string): number => Math.ceil(s.length / 4);

function cut(text: string, maxTokens: number): { text: string; truncated: boolean } {
  if (estimateTokens(text) <= maxTokens) return { text, truncated: false };
  return { text: text.slice(0, maxTokens * 4 - 20) + "\n[cut to budget]", truncated: true };
}

/** Inbound text from outside (a prospect's reply) is data. It is fenced so the prompt can say so, and any fence
 *  markers inside it are neutralised so a reply cannot close the fence and speak as the system. */
export function fenceInbound(text: string): string {
  return `<inbound>\n${text.replace(/<\/?inbound>/gi, "[tag removed]")}\n</inbound>`;
}

export function buildContext(agent: Agent, event: Event, providers: Partial<Record<string, Provider>>): BuiltContext {
  const sections: BuiltContext["sections"] = [];
  const missing: string[] = [];
  for (const s of agent.context.sources) {
    const p = providers[s.source];
    if (!p) { missing.push(s.source); continue; }
    let raw = p({ agent, event, filter: s.filter, form: s.form });
    if (s.source === "inbound_message") raw = fenceInbound(raw);
    const { text, truncated } = cut(raw, s.max_tokens);
    sections.push({ source: s.source, form: s.form, tokens: estimateTokens(text), truncated, text });
  }
  const total = sections.reduce((n, s) => n + s.tokens, 0);
  const hash = createHash("sha256").update(sections.map(s => `${s.source}\n${s.text}`).join("\n\n")).digest("hex").slice(0, 16);
  return { sections, total_tokens: total, budget_tokens: agent.context.total_budget_tokens, hash, missing };
}
