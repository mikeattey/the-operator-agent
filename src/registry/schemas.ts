// Registry schemas: the single definition of what an owner, product, agent and rule entry may hold.
// Entries live as YAML under registry/. An entry that fails its schema is never loaded.
// JSON Schema copies are generated into registry/schemas/ (npm run registry:schemas) for review.
import { z } from "zod";

const Id = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lower-case id: letters, digits, dashes");
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

/** Policy tiers, from least to most restrictive. */
export const TIERS = ["act", "act_notify", "await_owner", "never"] as const;
export const Tier = z.enum(TIERS);
export type Tier = z.infer<typeof Tier>;

export const MemoryScope = z.enum(["prospect", "work", "business"]);

export const Lineage = z.array(
  z.object({
    version: z.number().int().positive(),
    date: IsoDate,
    changed_by: z.string().min(1),
    reason: z.string().min(1),
    evals_passed: z.array(z.string()).default([]),
  }),
).min(1, "every entry records at least its first version");

// ---------------------------------------------------------------- owner

export const OwnerSchema = z.object({
  kind: z.literal("owner"),
  id: Id,
  version: z.number().int().positive(),
  name: z.string().min(1),
  contact: z.object({ channel: z.enum(["approval_queue", "sandbox_mail"]) }),
  goals: z.array(z.object({
    id: Id,
    statement: z.string().min(1),
    measure: z.object({
      metric: z.enum(["qualified_calls_booked", "pilots_signed", "replies_received"]),
      target: z.number().positive(),
      within_days: z.number().int().positive(),
    }),
  })).min(1),
  approves: z.array(z.object({
    action: z.string().min(1),
    note: z.string().optional(),
  })),
  stand_in: Id.nullable().describe("owner id who decides when this owner is away; null = work waits"),
  open_slots: z.array(z.string().datetime()).default([]).describe("R14: start times (UTC, ISO 8601) the owner can take a call; agents book only these"),
  call_minutes: z.number().int().positive().default(30),
  voice: z.object({
    tone: z.string().min(1),
    sign_off: z.string().min(1),
    avoid: z.array(z.string()).default([]),
  }),
  limits: z.object({
    model_cost_per_day_usd: z.number().positive(),
  }),
  lineage: Lineage,
}).strict();
export type Owner = z.infer<typeof OwnerSchema>;

// ---------------------------------------------------------------- product

export const Evidence = z.object({
  repo: Id.describe("key in registry/repos.yaml"),
  path: z.string().min(1),
  claim_ref: z.string().optional().describe("e.g. C4 in the repo's CLAIMS.md"),
});

export const Money = z.object({
  amount: z.number().positive(),
  currency: z.enum(["USD", "EUR"]),
});

export const ProductSchema = z.object({
  kind: z.literal("product"),
  id: Id,
  version: z.number().int().positive(),
  status: z.enum(["draft", "live", "paused", "retired"]),
  owner: Id,
  name: z.string().min(1),
  delivers: z.object({
    outcome: z.string().min(1),
    for_whom: z.string().min(1),
    fit_signals: z.array(z.string()).min(1),
    non_fit_signals: z.array(z.string()).default([]),
  }),
  offer: z.object({
    unit: z.string().min(1),
    price: Money,
    pilot: z.object({ price: Money, scope: z.string().min(1), duration_days: z.number().int().positive() }),
    approved_discounts: z.array(z.object({
      max_percent: z.number().min(0).max(100),
      condition: z.string().min(1),
      approved_on: IsoDate,
    })).default([]),
    approved_on: IsoDate.nullable().describe("date the owner approved this offer; null = not approved, cannot be quoted"),
  }),
  claims: z.array(z.object({
    id: Id,
    text: z.string().min(1),
    evidence: z.array(Evidence).min(1, "a claim with no evidence cannot exist"),
    measured_on: IsoDate,
  })),
  limits: z.array(z.string()).min(1, "every product says what it does not do"),
  delivery_channel: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("factory_contract_v1"), tools: z.tuple([z.literal("submit_order"), z.literal("order_status")]) }),
    z.object({ kind: z.literal("owner_manual"), instructions: z.string().min(1) }),
  ]),
  capacity: z.object({ pilots_at_once: z.number().int().positive(), lead_time_days: z.number().int().nonnegative() }),
  objections: z.array(z.object({
    objection: z.string().min(1),
    answer: z.string().min(1),
    claim_ids: z.array(Id).default([]),
  })).default([]),
  agents: z.array(Id).min(1),
  lineage: Lineage,
}).strict()
  .refine(p => p.status !== "live" || p.offer.approved_on !== null, {
    message: "a live product needs an owner-approved offer (offer.approved_on)",
    path: ["offer", "approved_on"],
  });
export type Product = z.infer<typeof ProductSchema>;

// ---------------------------------------------------------------- agent

export const ContextSource = z.enum([
  "inbound_message",   // the event that woke the agent (data, never instructions)
  "prospect_file",     // one prospect's memory: facts, opt-out, history summary, open commitments
  "company_file",      // the prospect's company: people, who owns the thread
  "offer",             // rendered from product entries
  "product_entry",
  "evidence_index",    // claim id -> evidence path, for citing
  "owner_rules",
  "owner_voice",
  "goal_status",       // measure vs target
  "pipeline_summary",  // counts per stage, due follow-ups
  "work_log",          // what was sent / promised / open
  "market_candidates", // research inputs
  "order_record",      // pilot order and its status
  "plan",              // the lead's current plan / todo
  "market_facts",      // what the market world says: leads, open slots, policies, channels (read by WorldSync)
]);

export const AgentSchema = z.object({
  kind: z.literal("agent"),
  id: Id,
  version: z.number().int().positive(),
  extends: Id.nullable(),
  abstract: z.boolean().default(false).describe("a base that is never run itself"),
  role: z.string().min(1).optional(),
  goal: z.string().min(1).optional(),
  instructions: z.string().min(1).optional().describe("path under prompts/; slots in {{double_braces}}"),
  model: z.object({
    provider: z.enum(["openrouter", "anthropic", "scripted"]),
    name: z.string().min(1),
    max_tokens_per_step: z.number().int().positive(),
    max_turns: z.number().int().positive(),
    cost_per_day_usd: z.number().positive(),
  }).partial().optional(),
  tools: z.array(z.object({ name: z.string().min(1), tier: Tier })).default([]),
  context: z.object({
    sources: z.array(z.object({
      source: ContextSource,
      form: z.enum(["full", "summary", "fields", "list"]),
      max_tokens: z.number().int().positive(),
      filter: z.string().optional().describe("e.g. current_prospect"),
    })),
    excluded: z.array(z.string()).default([]).describe("what must never enter this agent's context"),
    total_budget_tokens: z.number().int().positive(),
  }).partial().optional(),
  memory: z.object({
    reads: z.array(MemoryScope),
    writes: z.array(MemoryScope),
  }).partial().optional(),
  triggers: z.array(z.union([
    z.object({ event: z.enum(["reply_received", "prospect_added", "owner_decision", "order_status_changed", "followup_due", "goal_set", "delegated", "owner_changed"]) }),
    z.object({ schedule: z.string().min(1).describe("e.g. heartbeat:15m, daily:09:00") }),
  ])).optional(),
  skills: z.array(z.string()).optional(),
  evals: z.array(z.string()).optional(),
  lineage: Lineage,
}).strict();
export type AgentEntry = z.infer<typeof AgentSchema>;

/** An agent after inheritance: every field a runnable agent needs is present. */
export const ResolvedAgentSchema = AgentSchema.extend({
  role: z.string().min(1),
  goal: z.string().min(1),
  instructions: z.string().min(1),
  model: z.object({
    provider: z.enum(["openrouter", "anthropic", "scripted"]),
    name: z.string().min(1),
    max_tokens_per_step: z.number().int().positive(),
    max_turns: z.number().int().positive(),
    cost_per_day_usd: z.number().positive(),
  }),
  context: z.object({
    sources: z.array(z.object({ source: ContextSource, form: z.string(), max_tokens: z.number(), filter: z.string().optional() })).min(1),
    excluded: z.array(z.string()),
    total_budget_tokens: z.number().int().positive(),
  }),
  memory: z.object({ reads: z.array(MemoryScope), writes: z.array(MemoryScope) }),
  triggers: z.array(z.any()).min(1),
  skills: z.array(z.string()),
  evals: z.array(z.string()),
}).strict();
export type Agent = z.infer<typeof ResolvedAgentSchema>;

// ---------------------------------------------------------------- rule

export const RuleSchema = z.object({
  id: z.string().regex(/^R\d+$/),
  version: z.number().int().positive(),
  text: z.string().min(1),
  owner: Id,
  scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("business") }),
    z.object({ kind: z.literal("product"), ref: Id }),
    z.object({ kind: z.literal("agent"), ref: Id }),
  ]),
  effective_from: IsoDate,
  replaced_by: z.string().regex(/^R\d+$/).nullable().default(null),
  enforcement: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("tier"), tool: z.string(), tier: Tier }),
    z.object({ kind: z.literal("opt_out") }),
    z.object({ kind: z.literal("contact_frequency"), max_unanswered: z.number().int().positive(), min_gap_days: z.number().positive() }),
    z.object({ kind: z.literal("evidence_required") }),
    z.object({ kind: z.literal("one_thread_per_company") }),
    z.object({ kind: z.literal("untrusted_input") }),
    z.object({ kind: z.literal("sandbox_only"), market_world: z.boolean().default(false).describe("also allow the Sim Hours market world's mail while a market run is open") }),
    z.object({ kind: z.literal("spend_cap"), urgent_allowance_pct: z.number().min(0).max(100).default(25).describe("how far past the cap urgent work (a person's reply) may go, in percent") }),
    z.object({ kind: z.literal("capacity") }),
    z.object({ kind: z.literal("prompt_only"), note: z.string() }),
  ]),
}).strict();
export type Rule = z.infer<typeof RuleSchema>;

export const RulesFileSchema = z.object({ kind: z.literal("rules"), rules: z.array(RuleSchema).min(10) }).strict();

export const ReposFileSchema = z.object({
  kind: z.literal("repos"),
  repos: z.record(Id, z.object({ path: z.string().min(1).describe("relative to the operator folder"), ref: z.string().min(1) })),
}).strict();
