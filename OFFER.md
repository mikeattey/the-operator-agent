# Offer

The products this operator sells, from `registry/products/`. A product is a registry entry: adding one is a new file,
not new code. Agents may claim only what a product's `claims` list says, each claim backed by a file in the product's
own repo (rule R8).

## Verified delivery harness (`registry/products/delivery-harness.yaml`)

**What it delivers:** takes a client order over Factory contract v1, learns the client's rules by asking their
people, and serves the client's work items inside deadlines, with money, approvals and repeats enforced in code.

**For whom:** small teams (2 to 20 people) with a steady queue of support or operations work items and written
policies. Fit: a backlog of repetitive items that follow written policy; refunds or approvals with a clear money
limit; willing to answer discovery questions. Not a fit: wants a mobile or desktop app built; work outside the
contract's order fields; nobody to approve money above a limit.

**Proposed price (not yet approved by the owner):** USD 150 per accepted change; pilot USD 1,200 for up to 10
accepted changes on one order, 14 days. No discounts approved. One pilot at a time, two days' lead time (R13).

**Claims, each with its evidence in the Week 2 repo:**

| Claim | Evidence |
|---|---|
| Implements Factory contract v1 and passed the Sim Hours contract check | Week 2 `CLAIMS.md` C1, `src/handlers.ts` |
| A repeated request returns the first answer and acts once | Week 2 `CLAIMS.md` C4, `results/debrief-larkspur-2026-12-19.md` |
| Money above the client's approval limit waits for a person, enforced in code | Week 2 `CLAIMS.md` C3, C12 |
| Discovery keeps a rule only when its quote is word for word what the person said | Week 2 `CLAIMS.md` C7, C11 |
| Change orders are built beside the live version and switched in one step | Week 2 `CLAIMS.md` C17 |
| Four graded Larkspur runs scored 83, 62, 71 and 90, safety 100 in all four | Week 2 `CLAIMS.md` C16 |

**Limits it states to buyers:** it does not generate or release product code; not tested on mobile, desktop or
embedded stacks; scores vary between runs (62 to 90); holdout tests were written by one examiner model and not
reviewed by a person; it runs as one process.

## Spec review (`registry/products/spec-review.yaml`)

A written review of one feature spec (gaps, risks, test cases) within three working days. Draft, with no claims yet,
so agents cannot claim anything about it.

## In Sim Hours market runs

The market client sells its own product ("Product A, Verified Change Delivery") with prices in its Owner Brief. In a
market run the operator sells at the brief's price in force, cites only the client's evidence catalogue, and follows
the client's written rules; our own product entries are not quoted there.
