// The model boundary. An agent's model reads the assembled context and proposes actions; it never acts itself.
// Every proposal goes through the policy check in the executor.
import type { Agent } from "./registry/schemas.js";
import type { BuiltContext } from "./context.js";

export interface ProposedAction {
  tool: string;
  args: Record<string, unknown>;
  reason: string;
}

export interface ModelResult {
  actions: ProposedAction[];
  usage: { model: string; input_tokens: number; output_tokens: number; cost_usd: number };
  /** The model's text beside its tool calls, and why it stopped: traced when it proposes nothing. */
  text?: string;
  finish?: string;
}

export interface Model {
  propose(agent: Agent, context: BuiltContext): Promise<ModelResult>;
}

/** A model whose answers are scripted per agent. Used by tests and by the offline sales-week dry run. */
export class ScriptedModel implements Model {
  calls = 0;
  constructor(private script: (agent: Agent, context: BuiltContext) => ProposedAction[]) {}
  async propose(agent: Agent, context: BuiltContext): Promise<ModelResult> {
    this.calls++;
    return {
      actions: this.script(agent, context),
      usage: { model: `scripted/${agent.model.name}`, input_tokens: context.total_tokens, output_tokens: 50, cost_usd: 0 },
    };
  }
}
