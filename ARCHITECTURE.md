# Architecture

An operator that sells its owner's products. It is three layers: **agents** (registry entries), a **harness** (one
executor loop with policy, tools, memory and traces), and the **door** (Sim Hours' operator contract over the relay).
The model is a swappable part behind one interface.

```mermaid
flowchart LR
  SH[Sim Hours relay] -- describe / start_session / deliver / status / stop --> D[door.ts]
  D -- events --> DB[(SQLite: events, runs, actions, memory, pipeline)]
  DB --> EX[executor.ts]
  EX -- context recipe --> CX[context.ts + providers.ts]
  CX --> M[llm.ts: any OpenAI-compatible model]
  M -- proposed actions --> P[policy.ts]
  P -- act / act_notify / await_owner / never --> T[tools.ts]
  T -- action log is the outbox --> W[world.ts: market world MCP]
  W -- answers, webhooks --> D
  EX --> TR[trace.ts: traces/day.jsonl]
```

## The parts

| Part | File | What it does |
|---|---|---|
| Door | `src/door.ts`, `src/relay.ts` | Serves contract v1 (operator@1.0.0) over the relay: connects out, long-polls the inbox, answers each call once (a repeated call gets the same answer). |
| Executor | `src/executor.ts` | For each event, finds the agents its triggers name, builds each one's context, asks the model, runs the policy on every proposed action, and runs what passes. One company's events run in order; up to 4 companies at once. |
| Policy | `src/policy.ts` | Starts from the registry tier (which can only be tightened), then applies the owner's rules: opt-outs, ask-once, prices, the small-company hold after an owner change, slots, stage moves. |
| Tools | `src/tools.ts`, `src/registry/tools.ts` | Tools are code. Each names the business key of its effect, so the same effect proposed twice happens once. |
| World sync | `src/world.ts`, `src/market.ts` | Pushes done actions to the market world: writes first, then a few questions a tick; idempotency keys on writes; retries transient faults; approvals go to the owner's approvals channel with the lead_id as subject. |
| Context | `src/context.ts`, `src/providers.ts` | Builds each agent's context from the sources its registry entry names, each with a token budget; adds harness notes where code knows a fact better than the model. |
| Memory | `src/memory.ts` | Entries in three scopes (work, prospect, business) with what replaced what; not chat history. |
| Model | `src/llm.ts`, `src/model.ts` | OpenAI-compatible chat completions with tool calls: OpenRouter, NVIDIA, or Anthropic's compatible endpoint. The model proposes; it never acts. |
| Spend | `src/spend.ts` | Cost per call, per agent and per run; an agent over its budget waits. |
| Traces | `src/trace.ts` | One line per step: trigger, agent and version, context sources and tokens, proposals, policy decisions, results. |
| Registry | `registry/`, `src/registry/` | Owner, products, agents and rules as YAML, checked by schemas at load. `npm run registry:check` prints the effective tiers. |

## The agents

| Agent | Role | Writes to the world |
|---|---|---|
| lead | Plans toward the owner's goal, asks the owner's people and each prospect what the brief leaves out, delegates, reports to the owner. | questions, stage moves, reports |
| conversation | Answers every prospect message: replies, calls, quotes, orders, opt-outs, declines with hand-off. | mail, calendar, CRM |
| research | Reads the CRM, policy pages and market for the others; adds prospects. | prospects (add_prospect) |
| outreach | First contact and follow-ups within the contact limits (R3). | mail |
| pilot-delivery | Places pilot orders and tells the customer when an order goes live. | orders, customer notices |

All five extend `registry/agents/base.yaml`. Their prompts are in `prompts/`.

## Why our own loop and not a framework

One SQLite database holds the run state and the action log together, so a crash cannot leave a checkpoint saying
"sent" while the log says "not sent" (or the other way round). That is what makes exactly-once checkable. LangGraph.js
would add orchestration but not a persistent store in TypeScript; the loop here is small enough to read in one sitting.
