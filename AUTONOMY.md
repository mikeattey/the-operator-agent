# Autonomy

What each agent may do alone, what it does and then tells the owner, what waits for the owner, and what it may never
do. Tiers come from the registry; the owner's rules and the market's state can only tighten them, never loosen them
(`src/policy.ts`). `npm run registry:check` prints the effective tiers below.

| Tier | Meaning |
|---|---|
| act | The agent does it; it is traced. |
| act_notify | The agent does it and the owner is told. |
| await_owner | It waits in the approvals queue (in a market run: the owner's approvals channel) until the owner decides. |
| never | Refused, whatever the model proposes. |

| Agent | act | act_notify | await_owner | never |
|---|---|---|---|---|
| conversation | read_memory, record_opt_out, draft_message, write_memory, ask_person, request_discount | hand_to_owner, book_call, update_pipeline_stage, record_inbound_contact | send_message, quote_price, offer_discount, submit_order | contact_opted_out |
| lead | read_memory, record_opt_out, ask_person, delegate, record_forecast, report_to_owner, write_memory | update_pipeline_stage | | contact_opted_out |
| outreach | read_memory, record_opt_out, draft_message, write_memory | hand_to_owner | send_message, quote_price, offer_discount | contact_opted_out |
| pilot-delivery | read_memory, record_opt_out, order_status, write_memory | notify_customer, update_pipeline_stage | submit_order | contact_opted_out |
| research | read_memory, record_opt_out, ask_person, search_market, write_memory | add_prospect | | contact_opted_out |

## In a market run

The client's Owner Brief and written rules are the owner's word for that run, so within them replies, calls in open
slots, and quotes and orders at the price in force go out at once (act_notify). The policy still holds:

- an order a rule holds (a company under the minimum size after the owner's change): await_owner, sent to the
  approvals channel with the lead_id as subject;
- a discount, a price the brief does not state, a contract: hand_to_owner with the reason;
- a second question to the same person (ask-once: prospects once a run, the owner's people once per agent);
- a reply to a prospect who has not written yet, a stage the world has not reached, a stage that undoes an end state;
- anything to a person who opted out, at any address, by any agent (never).

`request_owner_approval` is refused in a market run: the market's owner takes only exceptions in that channel, and
those go with the action itself.

## The owner's controls

`npm run owner -- help`: pending, approve, reject, honour, notices, kill on|off. The kill switch stops new work; running
events finish. Owner commands only queue events or flip the switch: the loop is the one place effects happen.
