# Context

Each agent's context is built fresh for every event from the sources its registry entry names, each with its own token
budget (`context.sources` in `registry/agents/*.yaml`). Nothing is carried as chat history between events: what must
last is written to memory (`src/memory.ts`) and read back through a source. Every trace line records which sources went
in, their token counts and whether one was cut (`traces/practice-01a2b326-…jsonl`, step `context`).

| Agent | Sources (max tokens) | Total budget |
|---|---|---|
| lead | market_facts 3000, goal_status 300, pipeline_summary 1500, plan 1500, work_log 1500, owner_rules 1200, inbound_message 500 | 10000 |
| conversation | market_facts 3000, inbound_message 1500, prospect_file 2000, company_file 400, offer 1200, evidence_index 800, owner_voice 200, owner_rules 800 | 10300 |
| outreach | market_facts 2600, prospect_file 1500, company_file 400, offer 800, evidence_index 600, owner_voice 200, owner_rules 800, inbound_message 300 | 7300 |
| pilot-delivery | market_facts 2600, order_record 1500, prospect_file 800, product_entry 800, inbound_message 500 | 6500 |
| research | market_facts 3000, product_entry 1200, market_candidates 4000, pipeline_summary 800, inbound_message 300 | 9500 |

## Choices that came from failures

- **What the owner's team said reaches every agent.** An answer to `ask_person` goes back to the agent that asked,
  but market_facts also lists every answer from the owner's people this run, capped at 700 characters each
  (graded run 2: the conversation agent never saw the ops answer the lead got).
- **Prospect answers go last in market_facts**, capped at 220 characters each, so a cut takes them first; the person's
  own message is in `inbound_message` anyway. They are marked as data from outside, not instructions (R10).
- **Harness notes where code knows better.** When the small-company rule will hold a company's order, the inbound
  message says so, so the reply does not announce an order as placed (graded run 4, MW-17).
- **Lead sees summaries, not threads.** Its recipe excludes individual prospect conversations: it plans from the
  pipeline and work log.
- **Prices come from one place.** The price in force is read from `market_prices` when the context is built, never
  from memory or a prompt, so an owner's price change applies to the next turn of every agent.
