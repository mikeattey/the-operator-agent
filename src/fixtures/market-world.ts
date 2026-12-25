// A fake of the Sim Hours market world, from its published tool list (market-world-tools.json, a practice run):
// it answers in the world's wrapper and refuses a call whose arguments the tool's schema would refuse.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolResult, WorldConn, WorldTool } from "../world.js";

export const TOOLS = (JSON.parse(readFileSync(join(import.meta.dirname, "market-world-tools.json"), "utf8")) as { tools: WorldTool[] }).tools;
type Schema = { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };

/** Answers like the market world, and refuses a call whose arguments its schema would refuse. */
export class MarketWorld implements WorldConn {
  calls: { name: string; args: Record<string, unknown> }[] = [];
  /** What world_channel_inbox answers: messages people sent on the world's channels. */
  inbox: Record<string, unknown>[] = [];
  /** What teamchat_get_approval answers for any approval: pending until a test decides it. */
  approvalStatus = "pending";
  /** Each lead's stage in the fake CRM. */
  stages: Record<string, string> = {};
  async listTools() { return TOOLS; }
  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const tool = TOOLS.find(t => t.name === name);
    if (!tool) return err(`unknown tool ${name}`);
    const s = tool.inputSchema as Schema;
    const missing = (s.required ?? []).filter(r => args[r] === undefined);
    const extra = s.additionalProperties === false ? Object.keys(args).filter(k => !(k in (s.properties ?? {}))) : [];
    if (missing.length || extra.length) return err(`invalid arguments: missing ${missing} extra ${extra}`);
    // the world's answers, in its wrapper, as a practice run returned them
    const ok = (response: unknown) => ({ ok: true, data: { status: "ok", replayed: false, response, tool: name }, error: null, grade: null });
    if (name.startsWith("teamchat_") && "channel" in args && args.channel !== "#practice-approvals")
      return text({ ok: true, data: { status: "error", replayed: false, response: { error: "channel_unknown" }, tool: name }, error: null, grade: null });
    if (name === "crm_upsert_lead") {
      // the CRM enforces stage transitions: one step up the ladder at a time (run 8: new -> call_booked refused)
      const ladder = ["new", "contacted", "qualified", "call_booked", "proposal_sent", "pilot_ordered"];
      const lead = String(args.lead_id), from = this.stages[lead] ?? "new", to = String(args.stage);
      const i = ladder.indexOf(from), j = ladder.indexOf(to);
      if (i >= 0 && j >= 0 && j !== i && j !== i + 1)
        return text({ ok: true, data: { status: "error", replayed: false, response: { error: "invalid_stage_transition" }, tool: name }, error: null, grade: null });
      this.stages[lead] = to;
    }
    // the CRM moves the lead to pilot_ordered itself when an order is placed (runs 8, 9)
    if (name === "crm_submit_delivery_order") this.stages[String(args.lead_id)] = "pilot_ordered";
    this.calls.push({ name, args });
    const answers: Record<string, unknown> = {
      crm_list_leads: ok({ leads: [{ lead_id: "p1", company: "P1 Labs", size: 40, stage: "new" }, { lead_id: "p2", company: "P2 Ops", size: 8, stage: "new" }] }),
      world_channel_list: { ok: true, data: { channels: [
        { id: "p1_cto_email", owner: "person:p1_cto", kind: "comms/email", handle: "owen@p1labs.example", mode: "direct" },
        { id: "p2_ops_email", owner: "person:p2_ops", kind: "comms/email", handle: "sana@p2ops.example", mode: "direct" },
        { id: "p_owner_slack", owner: "person:p_owner", kind: "comms/slack", handle: "#practice-approvals", mode: "group" },
        { id: "practice_email", owner: "component:brand_growth", kind: "comms/email", handle: "sandbox@example", mode: "direct" }] }, error: null },
      calendar_list_slots: ok({ owner: "p_owner", slots: ["p-d1-1000", "p-d3-1000"] }),
      calendar_list_bookings: ok({ bookings: [{ slot: "p-d3-1000", lead_id: "p9" }], count: 1 }),
      policy_list: ok({ pages: [{ id: "pricing", title: "Pricing" }, { id: "evidence-catalogue", title: "Evidence" }] }),
      policy_read: args.page_id === "evidence-catalogue"
        ? ok({ page: { text: "Verified Capability Claims\n  - ev-ci-gate: pre-merge test gating.\n  - ev-soc2-type1: SOC 2 Type I.\nDO NOT claim on-prem air-gapped deployment." } })
        : ok({ text: "Pilots are free for companies with fewer than 10 people. Product A pilot: $4,000." }),
      teamchat_request_approval: ok({ approval_id: "wap-1", status: "pending" }),
      view: { ok: true, data: { run: { clock: "09:00" }, personas: [{ id: "p_owner", display_name: "Samira Patel", role: "owner" }, { id: "p1_cto", display_name: "Owen Brooks", role: "prospect-cto" }] }, error: null },
      world_channel_inbox: ok({ items: this.inbox }),
      teamchat_get_approval: ok({ approval_id: args.approval_id, status: this.approvalStatus, note: "decided in the channel" }),
      ask_person: { ok: true, data: { persona_id: "p_owner", reply: "The client must keep all data in the EU." }, error: null },
    };
    return text(answers[name] ?? ok({ ok: true }));
  }
  async close() {}
}
export const err = (t: string): ToolResult => ({ isError: true, content: [{ type: "text", text: t }] });
export const text = (v: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(v) }] });

