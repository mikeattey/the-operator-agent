// One agent turn as a LangGraph.js graph (OPERATOR_ENGINE=langgraph). It does what the executor's loop does, step by
// step, with the same functions; what LangGraph adds is the turn drawn as nodes and edges, and the owner's approval
// as interrupt(), resumed with Command({ resume }).
//
//   START -> start --not running--> END
//              |
//         spend_check -> build_context -> call_model --no reply to a person, not retried yet--> nudge -> call_model
//                                             |
//                                        next_action --none left--> finish -> END
//                                             |
//                                        check_policy --perform--> perform -> advance -> next_action
//                                             |  \--refused / skip--> advance
//                                             |
//                                        hold -> await_owner (interrupt) -> next_action
//
// Two records, one rule. The `runs` row is the durable record of the turn (the model output, saved with its cost,
// and the index of the next action) and the action log is the record of every effect. LangGraph's checkpoint (our
// SqliteCheckpointer, thread_id = run_id) is only where the graph stands. Every node re-reads the `runs` row and is
// safe to run twice, because LangGraph re-runs a node from its start when it resumes.
import { Annotation, Command, END, START, StateGraph, interrupt } from "@langchain/langgraph";
import type { BuiltContext, Event } from "./context.js";
import type { Db } from "./db.js";
import type { Checked, Executor, TurnBase } from "./executor.js";
import { SqliteCheckpointer } from "./graph-checkpoint.js";

/** The executor's turn steps the graph calls (the same ones its loop calls). */
export type TurnHost = Pick<Executor, "turnStart" | "turnSpendCheck" | "turnContext" | "turnModel" | "withNudge"
  | "turnCheck" | "turnPerform" | "turnSave" | "turnLoad" | "agentById">;

const last = <T>(fallback: T) => Annotation<T>({ reducer: (_old, v) => v, default: () => fallback });

export const TurnState = Annotation.Root({
  event: Annotation<Event>(),
  agentId: Annotation<string>(),
  runId: last<string>(""),
  base: last<TurnBase | null>(null),
  /** false when the run is done or waiting for the owner: the graph ends at once */
  running: last<boolean>(false),
  ctx: last<BuiltContext | null>(null),
  /** the model's first answer gave a person no reply; the next call carries the nudge */
  wantsNudge: last<boolean>(false),
  retried: last<boolean>(false),
  /** the action being handled: its index in the model output, and what the check decided */
  index: last<number>(0),
  checked: last<Checked | null>(null),
  /** the owner's decision, as handed to Command({ resume }) */
  decision: last<unknown>(null),
});
type S = typeof TurnState.State;

export function buildTurnGraph(host: TurnHost, db: Db) {
  const agent = (s: S) => host.agentById(s.agentId);
  const actions = (s: S) => host.turnLoad(s.runId).model_output?.actions ?? [];

  return new StateGraph(TurnState)
    .addNode("start", (s: S) => {
      const t = host.turnStart(s.event, agent(s));
      if (!t) return { running: false };
      return { running: true, runId: t.runId, base: t.base, index: t.cp.next, wantsNudge: false, retried: false, checked: null };
    })
    .addNode("spend_check", (s: S) => { host.turnSpendCheck(s.event, agent(s)); return {}; })
    .addNode("build_context", (s: S) => ({ ctx: host.turnContext(s.event, agent(s), s.base!) }))
    .addNode("call_model", async (s: S) => {
      const cp = host.turnLoad(s.runId);
      if (cp.model_output) return { wantsNudge: false }; // an earlier attempt kept its answer: never call the model again
      const ctx = s.retried ? host.withNudge(s.event, agent(s), s.ctx!) : s.ctx!;
      const r = await host.turnModel(s.event, agent(s), s.runId, cp, s.base!, ctx, s.retried);
      return { wantsNudge: r.nudge };
    })
    .addNode("nudge", () => ({ retried: true, wantsNudge: false }))
    .addNode("next_action", (s: S) => ({ index: host.turnLoad(s.runId).next, checked: null }))
    .addNode("check_policy", (s: S) => ({ checked: host.turnCheck(s.runId, agent(s), actions(s)[s.index]!, s.index, s.base!) }))
    .addNode("perform", (s: S) => { host.turnPerform(s.checked!); return {}; })
    .addNode("advance", (s: S) => {
      const cp = host.turnLoad(s.runId);
      cp.next = Math.max(cp.next, s.index + 1); // a replayed node never moves the index twice
      host.turnSave(s.runId, "running", cp);
      return {};
    })
    .addNode("hold", (s: S) => {
      const cp = host.turnLoad(s.runId);
      cp.next = Math.max(cp.next, s.index + 1);
      host.turnSave(s.runId, "waiting_owner", cp);
      return {};
    })
    .addNode("await_owner", (s: S) => {
      // the executor applied the decision (and performed the action, if approved) before resuming the graph
      const decision = interrupt({ run_id: s.runId, action_key: s.checked?.key ?? null });
      return { decision };
    })
    .addNode("finish", (s: S) => { host.turnSave(s.runId, "done", host.turnLoad(s.runId)); return {}; })

    .addEdge(START, "start")
    .addConditionalEdges("start", (s: S) => !s.running ? END : host.turnLoad(s.runId).model_output ? "next_action" : "spend_check")
    .addEdge("spend_check", "build_context")
    .addEdge("build_context", "call_model")
    .addConditionalEdges("call_model", (s: S) => s.wantsNudge ? "nudge" : "next_action")
    .addEdge("nudge", "call_model")
    .addConditionalEdges("next_action", (s: S) => s.index < actions(s).length ? "check_policy" : "finish")
    .addConditionalEdges("check_policy", (s: S) => s.checked!.route === "perform" ? "perform" : s.checked!.route === "wait" ? "hold" : "advance")
    .addEdge("perform", "advance")
    .addEdge("advance", "next_action")
    .addEdge("hold", "await_owner")
    .addEdge("await_owner", "next_action")
    .addEdge("finish", END)
    .compile({ checkpointer: new SqliteCheckpointer(db), name: "agent_turn" });
}

export type TurnGraph = ReturnType<typeof buildTurnGraph>;

/** Each turn may take many steps (several actions, each three or four nodes). */
const RECURSION_LIMIT = 1000;
/** The graph's checkpoint is saved when the graph stops: at the owner's pause (interrupt) or at the end. Durability
 *  between nodes comes from our own records, written by the nodes themselves: the `runs` row (model output with its
 *  cost, next action) and the action log. A crashed turn starts the graph again from `start`, which reads them. */
const config = (runId: string) => ({ configurable: { thread_id: runId }, recursionLimit: RECURSION_LIMIT, durability: "exit" as const });

/** Run one turn: a new turn, or one that a crash or a deferral stopped (the graph re-reads where it stood). */
export async function runTurn(graph: TurnGraph, event: Event, agentId: string, runId: string): Promise<void> {
  await graph.invoke({ event, agentId }, config(runId));
}

/** Resume a turn the owner has decided on. If the graph is not paused at await_owner (the turn was started by the
 *  loop engine, or its graph state was cleared), it is run from its start: the `runs` row says where it stands. */
export async function resumeTurn(graph: TurnGraph, event: Event, agentId: string, runId: string, decision: unknown): Promise<void> {
  const snapshot = await graph.getState(config(runId));
  const paused = snapshot.tasks.some(t => t.interrupts.length > 0);
  if (paused) await graph.invoke(new Command({ resume: decision }), config(runId));
  else await runTurn(graph, event, agentId, runId);
}
