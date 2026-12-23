// Loads and checks the registries. Nothing reads a registry entry except through loadRegistry():
// an entry that fails its schema, or a cross-reference that does not resolve, stops the load.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import {
  AgentSchema, OwnerSchema, ProductSchema, ReposFileSchema, ResolvedAgentSchema, RulesFileSchema,
  type Agent, type AgentEntry, type Owner, type Product, type Rule, type Tier,
} from "./schemas.js";
import { TIER_RANK, TOOL_CATALOG, stricter } from "./tools.js";

export interface Registry {
  root: string;
  owners: Map<string, Owner>;
  products: Map<string, Product>;
  agents: Map<string, Agent>;        // runnable agents only, inheritance resolved
  agentEntries: Map<string, AgentEntry>; // raw entries, including abstract bases
  rules: Rule[];                     // active rules (not replaced)
  allRules: Rule[];
  repos: Record<string, { path: string; ref: string }>;
}

export class RegistryError extends Error {
  constructor(public problems: string[]) {
    super(`registry check failed:\n- ${problems.join("\n- ")}`);
  }
}

function readYaml(file: string): unknown {
  return parse(readFileSync(file, "utf8"));
}

function yamlFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => f.endsWith(".yaml")).sort().map(f => join(dir, f));
}

function check<T>(schema: z.ZodType<T>, data: unknown, where: string, problems: string[]): T | undefined {
  const r = schema.safeParse(data);
  if (r.success) return r.data;
  for (const issue of r.error.issues) problems.push(`${where}: ${issue.path.join(".") || "(root)"}: ${issue.message}`);
  return undefined;
}

/** Inheritance: an instance changes only what differs from its base.
 *  - scalars and objects: deep-merged, instance wins
 *  - tools: merged by name; a tier can only be tightened, never loosened
 *  - context.excluded: union (an instance cannot remove an exclusion)
 *  - other arrays: instance replaces */
export function mergeAgent(base: Record<string, unknown>, inst: Record<string, unknown>, problems: string[], where: string): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(inst)) {
    if (v === undefined) continue;
    if (k === "tools") {
      const byName = new Map<string, Tier>();
      for (const t of (base.tools as { name: string; tier: Tier }[] | undefined) ?? []) byName.set(t.name, t.tier);
      for (const t of v as { name: string; tier: Tier }[]) {
        const prev = byName.get(t.name);
        if (prev && TIER_RANK[t.tier] < TIER_RANK[prev]) {
          problems.push(`${where}: tool ${t.name} loosens its base tier ${prev} to ${t.tier}; overrides may only tighten`);
          continue;
        }
        byName.set(t.name, t.tier);
      }
      out.tools = [...byName].map(([name, tier]) => ({ name, tier }));
    } else if (k === "context" && base.context) {
      const b = base.context as Record<string, unknown>;
      const i = v as Record<string, unknown>;
      out.context = {
        ...b, ...i,
        excluded: [...new Set([...((b.excluded as string[]) ?? []), ...((i.excluded as string[]) ?? [])])],
      };
    } else if (v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object" && !Array.isArray(base[k])) {
      out[k] = { ...(base[k] as object), ...(v as object) };
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function loadRegistry(root: string): Registry {
  const problems: string[] = [];
  const reg = resolve(root, "registry");

  // repos (where evidence lives)
  const reposFile = check(ReposFileSchema, readYaml(join(reg, "repos.yaml")), "repos.yaml", problems);
  const repos = reposFile?.repos ?? {};

  // owners
  const owners = new Map<string, Owner>();
  for (const f of yamlFiles(join(reg, "owners"))) {
    const o = check(OwnerSchema, readYaml(f), f.slice(root.length + 1), problems);
    if (o) owners.has(o.id) ? problems.push(`duplicate owner id ${o.id}`) : owners.set(o.id, o);
  }

  // agents: raw entries, then resolve inheritance
  const agentEntries = new Map<string, AgentEntry>();
  for (const f of yamlFiles(join(reg, "agents"))) {
    const a = check(AgentSchema, readYaml(f), f.slice(root.length + 1), problems);
    if (a) agentEntries.has(a.id) ? problems.push(`duplicate agent id ${a.id}`) : agentEntries.set(a.id, a);
  }
  const resolved = new Map<string, Record<string, unknown>>();
  const resolving = new Set<string>();
  const resolveAgent = (id: string): Record<string, unknown> | undefined => {
    if (resolved.has(id)) return resolved.get(id);
    const e = agentEntries.get(id);
    if (!e) return undefined;
    if (resolving.has(id)) { problems.push(`agent ${id}: inheritance cycle`); return undefined; }
    resolving.add(id);
    let merged: Record<string, unknown> = { ...e };
    if (e.extends) {
      const base = resolveAgent(e.extends);
      if (!base) problems.push(`agent ${id}: extends unknown agent ${e.extends}`);
      else {
        const { abstract: _a, lineage: _l, id: _i, version: _v, extends: _e, ...inheritable } = base;
        merged = mergeAgent(inheritable, e as Record<string, unknown>, problems, `agent ${id}`);
        merged.abstract = e.abstract ?? false;
      }
    }
    resolving.delete(id);
    resolved.set(id, merged);
    return merged;
  };
  const agents = new Map<string, Agent>();
  for (const id of agentEntries.keys()) {
    const m = resolveAgent(id);
    if (!m || m.abstract) continue;
    const a = check(ResolvedAgentSchema, m, `agent ${id} (after inheritance)`, problems);
    if (!a) continue;
    for (const t of a.tools) {
      const cat = TOOL_CATALOG[t.name];
      if (!cat) problems.push(`agent ${id}: unknown tool ${t.name}`);
      else if (cat.floor && stricter(cat.floor, t.tier) !== t.tier) problems.push(`agent ${id}: tool ${t.name} tier ${t.tier} is below its floor ${cat.floor}`);
    }
    if (!existsSync(join(root, "prompts", a.instructions))) problems.push(`agent ${id}: instructions file prompts/${a.instructions} not found`);
    const used = a.context.sources.reduce((s, x) => s + x.max_tokens, 0);
    if (used > a.context.total_budget_tokens) problems.push(`agent ${id}: context sources sum to ${used} tokens, over its budget ${a.context.total_budget_tokens}`);
    agents.set(id, a);
  }

  // products
  const products = new Map<string, Product>();
  for (const f of yamlFiles(join(reg, "products"))) {
    const p = check(ProductSchema, readYaml(f), f.slice(root.length + 1), problems);
    if (!p) continue;
    if (products.has(p.id)) { problems.push(`duplicate product id ${p.id}`); continue; }
    if (!owners.has(p.owner)) problems.push(`product ${p.id}: unknown owner ${p.owner}`);
    for (const a of p.agents) if (!agents.has(a)) problems.push(`product ${p.id}: unknown agent ${a}`);
    const claimIds = new Set(p.claims.map(c => c.id));
    for (const c of p.claims) for (const ev of c.evidence) {
      const repo = repos[ev.repo];
      if (!repo) problems.push(`product ${p.id} claim ${c.id}: unknown repo ${ev.repo}`);
      else if (!existsSync(resolve(root, repo.path, ev.path))) problems.push(`product ${p.id} claim ${c.id}: evidence ${ev.repo}:${ev.path} not found`);
    }
    for (const o of p.objections) for (const cid of o.claim_ids)
      if (!claimIds.has(cid)) problems.push(`product ${p.id}: objection "${o.objection}" cites unknown claim ${cid}`);
    products.set(p.id, p);
  }

  // rules
  const rulesFile = check(RulesFileSchema, readYaml(join(reg, "rules.yaml")), "rules.yaml", problems);
  const allRules = rulesFile?.rules ?? [];
  const ruleIds = new Set<string>();
  for (const r of allRules) {
    if (ruleIds.has(r.id)) problems.push(`duplicate rule id ${r.id}`);
    ruleIds.add(r.id);
    if (!owners.has(r.owner)) problems.push(`rule ${r.id}: unknown owner ${r.owner}`);
    if (r.scope.kind === "product" && !products.has(r.scope.ref)) problems.push(`rule ${r.id}: unknown product ${r.scope.ref}`);
    if (r.scope.kind === "agent" && !agentEntries.has(r.scope.ref)) problems.push(`rule ${r.id}: unknown agent ${r.scope.ref}`);
    if (r.enforcement.kind === "tier" && !TOOL_CATALOG[r.enforcement.tool]) problems.push(`rule ${r.id}: unknown tool ${r.enforcement.tool}`);
  }
  for (const r of allRules) if (r.replaced_by && !ruleIds.has(r.replaced_by)) problems.push(`rule ${r.id}: replaced_by unknown rule ${r.replaced_by}`);
  const rules = allRules.filter(r => !r.replaced_by);

  if (problems.length) throw new RegistryError(problems);
  return { root, owners, products, agents, agentEntries, rules, allRules, repos };
}

/** The tier an agent's tool runs under: the strictest of its entry, the catalog floor, and any active rule. */
export function effectiveTier(reg: Registry, agentId: string, tool: string): Tier {
  const agent = reg.agents.get(agentId);
  const entry = agent?.tools.find(t => t.name === tool);
  if (!agent || !entry) return "never"; // a tool the agent does not hold is never allowed
  let tier = entry.tier;
  const floor = TOOL_CATALOG[tool]?.floor;
  if (floor) tier = stricter(tier, floor);
  for (const r of reg.rules) {
    if (r.enforcement.kind !== "tier" || r.enforcement.tool !== tool) continue;
    if (r.scope.kind === "agent" && r.scope.ref !== agentId) continue;
    tier = stricter(tier, r.enforcement.tier);
  }
  return tier;
}

/** Every file the registry is built from, for change detection: the registry folder and the agents' prompts. */
function registryFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir).sort()) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ya?ml|md)$/.test(f)) out.push(p);
    }
  };
  walk(resolve(root, "registry"));
  walk(resolve(root, "prompts"));
  return out;
}

function fingerprint(root: string): string {
  const h = createHash("sha256");
  for (const f of registryFiles(root)) h.update(f).update("\0").update(readFileSync(f)).update("\0");
  return h.digest("hex");
}

export interface RegistrySource {
  /** The registry as the files say now. Reloads only when a file changed; an invalid edit keeps the last good registry. */
  (): Registry;
  /** The problems of the last edit that failed its check, or null when the files on disk are the registry in use. */
  readonly invalid: string[] | null;
}

/** A registry that follows edits to its files, so an owner's change (a new price, a new rule) holds from the next
 *  check on, without a restart. The first load must succeed; later an invalid edit is never read: the last good
 *  registry stays in use and `invalid` names the problems until the files are fixed. */
export function registrySource(root: string): RegistrySource {
  let current = loadRegistry(root);
  let seen = fingerprint(root);
  let invalid: string[] | null = null;
  const get = (() => {
    const now = fingerprint(root);
    if (now === seen) return current;
    seen = now;
    try { current = loadRegistry(root); invalid = null; }
    catch (e) {
      if (!(e instanceof RegistryError)) throw e;
      invalid = e.problems;
    }
    return current;
  }) as RegistrySource;
  Object.defineProperty(get, "invalid", { get: () => invalid });
  return get;
}
