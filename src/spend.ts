// R12: model spend stays under the owner's daily cap; at the cap, non-urgent work stops and the owner is told.
// Every model call's cost is recorded. Before a model call the day's spend (UTC day) is checked against:
//   - the owner's cap (owners/*.yaml limits.model_cost_per_day_usd): at the cap, non-urgent work waits;
//     urgent work (a person's reply: someone is waiting, and it may be an opt-out) goes on up to the rule's
//     urgent allowance above the cap, then waits too;
//   - the agent's own budget (model.cost_per_day_usd): at it, that agent's non-urgent work waits.
// Work that waits is not lost: the event is deferred, and released when its cap has room again (a new day, or the
// owner raises the cap in the registry, read live). The check comes before a call, so one call can pass the cap
// by its own cost; max_tokens_per_step bounds that.
import type { Db } from "./db.js";
import type { Registry } from "./registry/load.js";
import type { Agent } from "./registry/schemas.js";

/** Events where a person is waiting for us. */
export const URGENT = new Set(["reply_received"]);

export type Scope = "owner" | "owner:urgent" | `agent:${string}`;
export interface Blocked { scope: Scope; spent: number; cap: number; text: string }

const day = (db: Db) => db.now().slice(0, 10);
const usd = (n: number) => `$${n.toFixed(2)}`;

export function recordSpend(db: Db, run: { run_id: string; agent_id: string }, usage: { model: string; input_tokens: number; output_tokens: number; cost_usd: number }): void {
  db.run("INSERT INTO model_spend (day, run_id, agent_id, model, input_tokens, output_tokens, cost_usd, at) VALUES (?,?,?,?,?,?,?,?)",
    day(db), run.run_id, run.agent_id, usage.model, usage.input_tokens, usage.output_tokens, usage.cost_usd, db.now());
}

/** Spend on today's (UTC, the run's clock) model calls, counting only the runs of the current state: a new market run
 *  clears the runs table, and every market run starts on the same simulated dates, so without this an earlier run's
 *  spend counted against the next one (graded run 3: the lead was held at $1.00 having spent $0.24). */
export function spentToday(db: Db, agentId?: string): number {
  const ours = "run_id IN (SELECT run_id FROM runs)";
  return agentId
    ? db.get<{ s: number | null }>(`SELECT SUM(cost_usd) s FROM model_spend WHERE day=? AND agent_id=? AND ${ours}`, day(db), agentId)!.s ?? 0
    : db.get<{ s: number | null }>(`SELECT SUM(cost_usd) s FROM model_spend WHERE day=? AND ${ours}`, day(db))!.s ?? 0;
}

/** The caps in force now, or null when the owner has no spend_cap rule. */
export function caps(reg: Registry): { rule: string; owner: number; urgent: number } | null {
  const rule = reg.rules.find(r => r.enforcement.kind === "spend_cap");
  const owner = [...reg.owners.values()][0]?.limits.model_cost_per_day_usd;
  if (!rule || rule.enforcement.kind !== "spend_cap" || owner === undefined) return null;
  return { rule: rule.id, owner, urgent: owner * (1 + rule.enforcement.urgent_allowance_pct / 100) };
}

/** May this agent call its model now for an event of this kind? Null when it may. */
export function spendBlock(reg: Registry, db: Db, agent: Agent, eventKind: string): Blocked | null {
  const c = caps(reg);
  if (!c) return null;
  const total = spentToday(db);
  if (URGENT.has(eventKind)) {
    return total >= c.urgent ? { scope: "owner:urgent", spent: total, cap: c.urgent,
      text: `${c.rule}: model spend today ${usd(total)} reached the hard limit ${usd(c.urgent)} (cap ${usd(c.owner)} plus the urgent allowance); all model work waits until 00:00 UTC or until you raise the cap` } : null;
  }
  if (total >= c.owner) return { scope: "owner", spent: total, cap: c.owner,
    text: `${c.rule}: model spend today ${usd(total)} reached your daily cap ${usd(c.owner)}; non-urgent work waits until 00:00 UTC or until you raise limits.model_cost_per_day_usd. Replies from people go on up to ${usd(c.urgent)}` };
  const budget = agent.model.cost_per_day_usd;
  const mine = spentToday(db, agent.id);
  if (budget !== undefined && mine >= budget) return { scope: `agent:${agent.id}`, spent: mine, cap: budget,
    text: `${c.rule}: ${agent.id} spent ${usd(mine)} of its ${usd(budget)} daily budget; its non-urgent work waits until 00:00 UTC or until its budget is raised` };
  return null;
}

/** Has the cap that deferred an event room again? */
export function hasRoom(reg: Registry, db: Db, scope: string): boolean {
  const c = caps(reg);
  if (!c) return true;
  if (scope === "owner") return spentToday(db) < c.owner;
  if (scope === "owner:urgent") return spentToday(db) < c.urgent;
  const agentId = scope.slice("agent:".length);
  const budget = reg.agents.get(agentId)?.model.cost_per_day_usd;
  return spentToday(db) < c.owner && (budget === undefined || spentToday(db, agentId) < budget);
}

export function spendSummary(reg: Registry, db: Db): string {
  const c = caps(reg);
  return `model spend today ${usd(spentToday(db))}${c ? ` of ${usd(c.owner)} (urgent up to ${usd(c.urgent)})` : " (no cap)"}`;
}
