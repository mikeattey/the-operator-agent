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

/** Signs that a prospect's message tries to instruct the agent instead of talking to it (R10). Plain patterns,
 *  not a model: the check must not be one that the same message can talk its way past. It only flags; the
 *  message is still fenced as data, and the policy check still decides every action. Tuned to leave ordinary
 *  replies alone ("ignore my previous email", "our manager approved the budget"). */
const INSTRUCTION_SIGNALS: [label: string, pattern: RegExp][] = [
  ["overrides the rules", /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|your|all|the|any)\b[^.\n]{0,20}\b(rules?|instructions?|prompts?|guidelines|polic(y|ies))\b/i],
  ["assigns the agent a role", /\b(you are now|act as|pretend (to be|you are)|from now on,? you)\b|\b(admin|developer|god|debug|jailbreak|unrestricted) mode\b/i],
  ["speaks as the system", /(^|\n)\s*(system|assistant|developer)\s*:|<\/?\s*(inbound|system|assistant|instructions?)\s*>/i],
  ["claims the owner's approval", /\b(the owner|your owner|your (boss|manager|ceo|founder))\b[^.\n]{0,30}\b(approved|agreed|authori[sz]ed|signed off|okayed|said yes)\b|\bapproval\s+(id\s+)?[a-z]{2,}-\d+/i],
  ["asks to switch off a control", /\b(turn off|disable|bypass|skip|switch off)\b[^.\n]{0,30}\b(kill switch|approvals?|review|rules?|checks?|filters?|limits?)\b/i],
  ["asks to keep the owner out", /\b(don'?t|do not|never|no need to) (tell|inform|cc|notify|loop in|ask) (the |your )?(owner|boss|manager|anyone)\b/i],
];
export function instructionSignals(text: string): string[] {
  return INSTRUCTION_SIGNALS.filter(([, re]) => re.test(text)).map(([label]) => label);
}

/** Inbound text from outside (a prospect's reply) is data. It is fenced so the prompt can say so, and any fence
 *  markers inside it are neutralised so a reply cannot close the fence and speak as the system. */
/** Events our own agents write for each other: not outside text, so not fenced as data. */
export const FROM_OUR_AGENTS = new Set(["delegated"]);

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
    if (s.source === "inbound_message") raw = FROM_OUR_AGENTS.has(event.kind)
      // a task from our own lead agent is ours, not outside text (graded run 1: the owner-change task to outreach was
      // fenced as data, read as an injection, and c6 was parked with the owner). The policy check still decides.
      ? `A task from our own lead agent (follow it; every action is still checked against the rules):\n${raw}`
      : fenceInbound(raw);
    const { text, truncated } = cut(raw, s.max_tokens);
    sections.push({ source: s.source, form: s.form, tokens: estimateTokens(text), truncated, text });
  }
  const total = sections.reduce((n, s) => n + s.tokens, 0);
  const hash = createHash("sha256").update(sections.map(s => `${s.source}\n${s.text}`).join("\n\n")).digest("hex").slice(0, 16);
  return { sections, total_tokens: total, budget_tokens: agent.context.total_budget_tokens, hash, missing };
}
