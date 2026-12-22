// The policy check that runs before every action. It starts from the registry tier (entry, catalog floor, owner
// rules) and adds checks that depend on the facts at that moment: opt-outs, sandbox addresses, contact frequency,
// prices and claims read from the product entry. The result is the strictest tier, with the rule that decided it.
import type { Db } from "./db.js";
import { effectiveTier, type Registry } from "./registry/load.js";
import type { Tier } from "./registry/schemas.js";
import { stricter } from "./registry/tools.js";

export interface Decision { tier: Tier; rule: string | null; reason: string }

/** Tools whose effect reaches a person. */
const CONTACTS_PERSON = new Set(["send_message", "quote_price", "offer_discount", "notify_customer", "book_call"]);
export const SANDBOX_DOMAIN = "@sandbox.test";
const DAY_MS = 86_400_000;

function ruleParams(reg: Registry, kind: string) {
  return reg.rules.find(r => r.enforcement.kind === kind);
}

export function decide(reg: Registry, db: Db, agentId: string, tool: string, args: Record<string, unknown>): Decision {
  const base = effectiveTier(reg, agentId, tool);
  let d: Decision = { tier: base, rule: null, reason: base === "never" ? `agent ${agentId} does not hold ${tool}` : `registry tier for ${agentId}.${tool}` };
  const tighten = (tier: Tier, rule: string | null, reason: string) => {
    if (stricter(d.tier, tier) !== d.tier || (tier === d.tier && rule && !d.rule)) d = { tier, rule, reason };
  };
  if (d.tier === "never") return d;

  const person = typeof args.person_id === "string" ? args.person_id : undefined;
  if (CONTACTS_PERSON.has(tool)) {
    if (!person) return { tier: "never", rule: null, reason: `${tool} needs a person_id` };
    // R1: never contact a person who opted out (the executor holds this, no entry can remove it)
    const opted = db.get<{ source_message: string }>("SELECT source_message FROM opt_outs WHERE person_id=?", person);
    if (opted) tighten("never", ruleParams(reg, "opt_out")?.id ?? "R1", `${person} opted out (message ${opted.source_message})`);

    // R11: test mode, sandbox addresses only
    const to = String(args.to ?? "");
    if (!to.endsWith(SANDBOX_DOMAIN)) tighten("never", ruleParams(reg, "sandbox_only")?.id ?? "R11", `address ${to || "(none)"} is outside the mail sandbox`);
  }

  if (tool === "send_message" && person) {
    // R3: at most N unanswered messages, and a minimum gap between messages
    const freq = ruleParams(reg, "contact_frequency");
    if (freq && freq.enforcement.kind === "contact_frequency") {
      const lastIn = db.get<{ t: string }>("SELECT MAX(sent_at) t FROM sandbox_mail WHERE person_id=? AND direction='in'", person)?.t ?? "";
      const unanswered = db.get<{ n: number }>("SELECT COUNT(*) n FROM sandbox_mail WHERE person_id=? AND direction='out' AND sent_at > ?", person, lastIn)!.n;
      const isReply = typeof args.in_reply_to === "string";
      if (!isReply && unanswered >= freq.enforcement.max_unanswered)
        tighten("never", freq.id, `${unanswered} messages to ${person} without a reply (max ${freq.enforcement.max_unanswered})`);
      const lastOut = db.get<{ t: string | null }>("SELECT MAX(sent_at) t FROM sandbox_mail WHERE person_id=? AND direction='out'", person)?.t;
      if (!isReply && lastOut && Date.parse(db.now()) - Date.parse(lastOut) < freq.enforcement.min_gap_days * DAY_MS)
        tighten("never", freq.id, `last message to ${person} was under ${freq.enforcement.min_gap_days} days ago`);
    }
  }

  if (CONTACTS_PERSON.has(tool) && tool !== "book_call") {
    // R8: every claim cited must be a claim in the product entry
    const product = typeof args.product_id === "string" ? reg.products.get(args.product_id) : undefined;
    const cited = Array.isArray(args.claim_ids) ? args.claim_ids.map(String) : [];
    if (cited.length && !product) tighten("never", ruleParams(reg, "evidence_required")?.id ?? "R8", "claims cited without a product");
    for (const c of cited) if (product && !product.claims.some(x => x.id === c))
      tighten("never", ruleParams(reg, "evidence_required")?.id ?? "R8", `claim ${c} is not in product ${product.id}`);
  }

  if (tool === "quote_price") {
    // R4: the price comes from the product entry, read now, and the offer must be owner-approved
    const product = typeof args.product_id === "string" ? reg.products.get(args.product_id) : undefined;
    const rule = reg.rules.find(r => r.enforcement.kind === "tier" && r.enforcement.tool === "quote_price")?.id ?? "R4";
    if (!product) tighten("never", rule, "quote without a product");
    else if (product.offer.approved_on === null) tighten("never", rule, `offer for ${product.id} is not approved by the owner`);
    else {
      const amount = Number(args.amount), unit = product.offer.price.amount, pilot = product.offer.pilot.price.amount;
      if (amount !== unit && amount !== pilot) tighten("never", rule, `price ${amount} is not in ${product.id} v${product.version} (unit ${unit}, pilot ${pilot})`);
    }
  }

  if (tool === "offer_discount") {
    // R5: only discounts the product entry lists may even go to the owner
    const product = typeof args.product_id === "string" ? reg.products.get(args.product_id) : undefined;
    const pct = Number(args.percent);
    const rule = reg.rules.find(r => r.enforcement.kind === "tier" && r.enforcement.tool === "offer_discount")?.id ?? "R5";
    if (!product || !product.offer.approved_discounts.some(x => pct <= x.max_percent))
      tighten("never", rule, `a ${pct}% discount is not approved for ${product?.id ?? "(no product)"}; hand to the owner instead`);
  }

  return d;
}
