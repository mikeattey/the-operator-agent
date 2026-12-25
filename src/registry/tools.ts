// The tool catalog. Tools are code; agents name them in their registry entry with a policy tier.
// A tool an agent names must be here. Some tools have a floor tier that no entry can go below.
import type { Tier } from "./schemas.js";

export const TOOL_CATALOG: Record<string, { description: string; floor?: Tier }> = {
  read_memory: { description: "Read memory entries in the agent's allowed scopes" },
  write_memory: { description: "Write a memory entry (source, time, scope recorded)" },
  forget_entry: { description: "Forget a memory entry on request", floor: "act_notify" },
  search_market: { description: "Look up candidate teams in the market directory" },
  add_prospect: { description: "Add a prospect to the pipeline" },
  draft_message: { description: "Draft a message to a prospect (not sent)" },
  send_message: { description: "Send an approved draft through the mail sandbox", floor: "act_notify" },
  propose_template: { description: "Propose a new message template", floor: "await_owner" },
  quote_price: { description: "Put a price or pilot terms in a message", floor: "await_owner" },
  offer_discount: { description: "Offer a discount", floor: "await_owner" },
  update_pipeline_stage: { description: "Move a prospect to a pipeline stage" },
  record_opt_out: { description: "Record that a person asked not to be contacted" },
  book_call: { description: "Book a call with the owner in an open slot", floor: "act_notify" },
  request_owner_approval: { description: "Put an item in the owner's approval queue" },
  hand_to_owner: { description: "Hand a prospect to the owner with a reason" },
  submit_order: { description: "Place a pilot order through the product's delivery channel", floor: "await_owner" },
  order_status: { description: "Read a pilot order's status" },
  notify_customer: { description: "Send a status update to a signed customer", floor: "act_notify" },
  delegate: { description: "Hand a task to a specialist agent" },
  record_forecast: { description: "Record a forecast before a campaign or follow-up plan" },
  report_to_owner: { description: "Send the owner a report" },
  ask_person: { description: "Ask a person in the market world a question (the owner or a prospect); the answer comes back as an event" },
  record_inbound_contact: { description: "Record a colleague's own inbound message at a company where someone else opted out" },
  request_discount: { description: "Ask the market for the owner's written decision on a discount; grants nothing by itself" },
  contact_opted_out: { description: "Contact a person who opted out (exists only to be refused)", floor: "never" },
};

export const TIER_RANK: Record<Tier, number> = { act: 0, act_notify: 1, await_owner: 2, never: 3 };
export const stricter = (a: Tier, b: Tier): Tier => (TIER_RANK[a] >= TIER_RANK[b] ? a : b);
