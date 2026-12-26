# Architecture

An operator that sells its owner's products. It is three layers: **agents** (registry entries), a **harness** (one
executor with policy, tools, memory and traces), and the **door** (Sim Hours' operator contract over the relay).
The model is a swappable part behind one interface, and so is the engine that runs one agent turn: our own loop
(the default) or a LangGraph.js graph.

```mermaid
flowchart LR
  SH[Sim Hours relay] -- describe / start_session / deliver / status / stop --> D[door.ts]
  D -- events --> DB[(SQLite: events, runs, actions, memory, pipeline)]
  DB --> EX[executor.ts]
  EX -- one agent turn --> G[loop, or graph.ts: LangGraph.js]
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
| Turn engine | `src/executor.ts`, `src/graph.ts`, `src/graph-checkpoint.ts` | One agent turn: start, spend check, context, model, the nudge retry, then each proposed action through policy to perform or to the owner. The same steps run as our loop or as a LangGraph.js graph (`OPERATOR_ENGINE`). |
| Policy | `src/policy.ts` | Starts from the registry tier (which can only be tightened), then applies the owner's rules: opt-outs, ask-once, prices, the small-company hold after an owner change, slots, stage moves. |
| Tools | `src/tools.ts`, `src/registry/tools.ts` | Tools are code. Each names the business key of its effect, so the same effect proposed twice happens once. |
| World sync | `src/world.ts`, `src/market.ts` | Pushes done actions to the market world: writes first, then a few questions a tick; idempotency keys on writes; retries transient faults; approvals go to the owner's approvals channel with the lead_id as subject. |
| Context | `src/context.ts`, `src/providers.ts` | Builds each agent's context from the sources its registry entry names, each with a token budget; adds harness notes where code knows a fact better than the model. |
| Memory | `src/memory.ts` | Entries in three scopes (work, prospect, business) with what replaced what; not chat history. |
| Model | `src/llm.ts`, `src/model.ts` | OpenAI-compatible chat completions with tool calls: OpenRouter, NVIDIA, or Anthropic's compatible endpoint. The model proposes; it never acts. |
| Spend | `src/spend.ts` | Cost per call, per agent and per run; an agent over its budget waits. |
| Traces | `src/trace.ts` | One line per step: trigger, agent and version, context sources and tokens, proposals, policy decisions, results. |
| Parity replay | `src/parity.ts` | Replays a saved run through both engines, giving each turn the model's saved answer, and compares the action logs. |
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

## Two turn engines: our loop and LangGraph.js

The operator was built on its own loop, and that loop stays the default. One SQLite database holds the run state and
the action log together, so a crash cannot leave a checkpoint saying "sent" while the log says "not sent" (or the
other way round). That is what makes exactly-once checkable.

The same turn also runs as a LangGraph.js graph (`src/graph.ts`, `OPERATOR_ENGINE=langgraph`). Both engines call the
same step methods on the executor (`turnStart`, `turnSpendCheck`, `turnContext`, `turnModel`, `withNudge`,
`turnCheck`, `turnPerform`), so the policy and the effects are the same code under either.

```
start --not running--> END          (--model output already saved--> next_action)
spend_check -> build_context -> call_model --person's message, no outward action, first try--> nudge -> call_model
next_action --none left--> finish -> END
check_policy --perform--> perform -> advance -> next_action
             --refused--> advance
             --owner--> hold -> await_owner: interrupt() ... Command({resume}) -> next_action
```

| LangGraph's | Ours |
|---|---|
| The graph: nodes, conditional edges, the state and its reducers | Every node's work: policy, tools, `perform()`, memory, context, the model adapter |
| Pausing for the owner: `interrupt()` in `await_owner`, resumed with `Command({resume})` | The owner's decision: `applyDecision` checks the action again and performs, refuses or re-quotes it before the graph resumes |
| The checkpointer interface (`BaseCheckpointSaver`) | Its store: `src/graph-checkpoint.ts`, tables `graph_checkpoints` and `graph_writes` in the operator's SQLite file |
| `recursionLimit`, the run config | The event queue, lanes, deferral, kill switch, recovery and world sync around each turn |

The rules both engines keep:

1. The action log is the record of effects. A graph checkpoint only says where a turn is; if the two disagree, the
   log wins. A test deletes every graph checkpoint after a crash and the turn still finishes with one send.
2. Every node is safe to run twice. Each node reads the `runs` row again, and `call_model` makes no model call when
   the row already holds the model's answer.
3. The graph checkpoints when it pauses or ends (`durability: "exit"`), not after every node: each node saves the
   `runs` row itself, in the same transaction as its spend or effect, so a checkpoint per node would only add time.
4. A decision for a turn the other engine started still works. With no graph paused, the graph starts from the
   `runs` row.

The check: `npm run check` runs the whole suite under both engines (187 tests each). One test is engine-specific.
The lanes test still proves that three companies wait on their models at once (`maxInFlight === 3`) under both
engines, but its 100 ms wall-clock limit applies to the loop only, because LangGraph adds 2 to 5 ms per turn (the loop: under 1 ms).
`npm run parity -- <run.db>` replays a saved market run through both engines. On graded run 6 (123 actions, 45 runs,
46 model calls) the two action logs are identical, and 121 of 123 actions match the original run. The other 2 are
calls refused under R14 because the saved state keeps only the last read of the owner's slots, where those slots are
already booked. Graded runs are a hold-out, so that snapshot is not in the repository; `src/parity.test.ts` runs the
same comparison on a run made in the test.
