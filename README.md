# Operator agent (TRP2 Week 3)

A persistent, multi-agent operator that sells the products its owner registers, starting with the Week 2
delivery harness. Agents, owner, products and rules are registry entries (`registry/`); one executor runs every
agent, checks every action against a policy tier, and performs it exactly once.

Work in progress. Full README, OFFER.md, RULES.md, ARCHITECTURE.md and the rest come with the final submission.

## Run

    npm install
    npm run check            # type check + tests + registry check
    npm run registry:check   # load every registry entry and print the effective policy tiers

    npm start                # run the loop (Ctrl-C stops after the current event)
    npm start -- --once      # process what is queued, then exit
    npm run owner -- help    # the owner's side, from another terminal: pending, approve, reject,
                             # honour, notices, kill on|off, assign, ingest, status

Both sides share `data/operator.db` (git-ignored); traces go to `data/traces/`. Owner commands only queue
events or flip the kill switch: the loop is the one place effects happen. Settings come from the environment:
`OPERATOR_DB`, `OPERATOR_TRACES` (`off` to disable), `OPERATOR_ROOT`, `OPERATOR_CONCURRENCY` (companies handled at
once, default 4; one company's events always run in order), `OPERATOR_MODEL` (only `dry-run` so far:
agents get their context and propose nothing).

## Branches

- `main` is stable: every commit on it passes `npm run check`.
- New work goes on `feat/<topic>` (or `fix/<topic>`), branched from `main`.
- Merge back to `main` only when `npm run check` passes on the branch.
- Tag submission points on `main` (e.g. `interim`, `final`).
