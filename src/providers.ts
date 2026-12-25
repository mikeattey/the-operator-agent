// The context sources an agent's recipe names, filled from our own state: the event, the open market session,
// the pipeline, the action log and the registry. A source with nothing to say says so in one line, so the model
// knows it looked and found nothing instead of guessing.
import type { Db } from "./db.js";
import type { Provider } from "./context.js";
import type { Memory } from "./memory.js";
import type { Registry } from "./registry/load.js";

const scalar = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const SKIP = new Set(["market", "text", "body", "agent"]);

/** Fields as `key: value` lines; the raw market payload adds the fields our mapping did not name. */
function fields(p: Record<string, unknown>): string[] {
  const out = Object.entries(p).filter(([k, v]) => !SKIP.has(k) && scalar(v)).map(([k, v]) => `${k}: ${String(v)}`);
  const market = p.market && typeof p.market === "object" ? p.market as Record<string, unknown> : {};
  for (const [k, v] of Object.entries(market)) if (!SKIP.has(k) && !(k in p)) out.push(`${k}: ${scalar(v) ? String(v) : JSON.stringify(v)}`);
  return out;
}

export function defaultProviders(db: Db, mem: Memory, reg: () => Registry): Record<string, Provider> {
  const session = () => db.get<{ run_id: string; client_name: string | null; goal: string | null; brief: string | null; products: string | null; deadline_at: string | null }>(
    "SELECT run_id, client_name, goal, brief, products, deadline_at FROM sessions WHERE stopped_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1");
  const pipeline = () => db.all<{ person_id: string; company_id: string | null; stage: string; reason: string | null }>(
    "SELECT person_id, company_id, stage, reason FROM pipeline ORDER BY updated_at DESC LIMIT 40");

  return {
    inbound_message: ({ event }) => {
      const p = event.payload;
      const text = typeof p.text === "string" ? p.text : typeof p.body === "string" ? p.body : "";
      return [`event: ${event.kind}`, ...fields(p), "", text || "(no message text)"].join("\n");
    },
    goal_status: () => {
      const s = session();
      if (!s) return "(no market run open)";
      const goal = (() => { try { return JSON.parse(s.goal ?? "null"); } catch { return s.goal; } })();
      const booked = db.get<{ n: number }>("SELECT COUNT(*) n FROM pipeline WHERE stage IN ('call_booked','pilot_proposed','pilot_signed')")!.n;
      return [`client: ${s.client_name ?? "?"}`, `brief: ${s.brief ?? "?"}`,
        `goal: ${typeof goal === "object" && goal ? `${goal.text ?? ""} (measure: ${goal.measure ?? "?"})` : String(goal ?? "?")}`,
        `products: ${s.products ?? "?"}`, `deadline: ${s.deadline_at ?? "none given"}`, `now: ${db.now()}`,
        `calls booked or further: ${booked}`].join("\n");
    },
    pipeline_summary: () => {
      const rows = pipeline();
      return rows.length ? rows.map(r => `${r.person_id}${r.company_id ? ` (${r.company_id})` : ""}: ${r.stage}${r.reason ? `, ${r.reason}` : ""}`).join("\n") : "(pipeline empty)";
    },
    work_log: () => {
      const rows = db.all<{ agent_id: string; tool: string; state: string; reason: string | null }>(
        "SELECT agent_id, tool, state, reason FROM actions WHERE state IN ('awaiting_owner','approved','executing','deferred') ORDER BY created_at DESC LIMIT 20");
      const due = mem.openCommitments().map(c => `commitment ${c.subject}: ${c.value}`);
      return [...rows.map(r => `${r.agent_id} ${r.tool} ${r.state}${r.reason ? `: ${r.reason}` : ""}`), ...due].join("\n") || "(nothing open)";
    },
    plan: () => mem.current("work", "plan").map(e => `${e.key}: ${e.value}`).join("\n") || "(no plan written yet)",
    owner_rules: () => reg().rules.filter(r => !r.replaced_by).map(r => `${r.id}: ${r.text}`).join("\n"),
    owner_voice: () => { const o = [...reg().owners.values()][0]; return o ? `${o.voice.tone}. Sign off: ${o.voice.sign_off}.` : "(no owner voice)"; },
    company_file: ({ event }) => {
      const c = typeof event.payload.company_id === "string" ? event.payload.company_id : undefined;
      if (!c) return "(no company named in this event)";
      return mem.current("prospect", `company:${c}`).map(e => `${e.kind} ${e.key}: ${e.value}`).join("\n") || `(nothing known yet about ${c})`;
    },
    offer: () => {
      const s = session();
      const market = s?.products ? `market products in this run: ${s.products}` : "";
      const ours = [...reg().products.values()].map(p => `${p.id} (${p.status}): ${p.name}; price ${p.offer.price.amount} ${p.offer.price.currency}` +
        `${p.offer.approved_on ? "" : ", NOT approved: do not quote"}`).join("\n");
      return [market, ours].filter(Boolean).join("\n");
    },
  };
}
