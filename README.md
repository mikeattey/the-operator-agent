# Operator agent (TRP2 Week 3)

A persistent, multi-agent operator that sells the products its owner registers, starting with the Week 2
delivery harness. Agents, owner, products and rules are registry entries (`registry/`); one executor runs every
agent, checks every action against a policy tier, and performs it exactly once.

Work in progress. Full README, OFFER.md, RULES.md, ARCHITECTURE.md and the rest come with the final submission.

## Run

    npm install
    npm run check            # type check + tests + registry check
    npm run registry:check   # load every registry entry and print the effective policy tiers

    npm start                # run the loop (Ctrl-C: running events finish, no new ones start)
    npm start -- --once      # process what is queued, then exit
    npm run owner -- help    # the owner's side, from another terminal: pending, approve, reject,
                             # honour, notices, kill on|off, assign, ingest, status
    npm run door             # a market run: serve Sim Hours' operator contract over the relay, and run the loop

Both sides share `data/operator.db` (git-ignored); traces go to `data/traces/`. Owner commands only queue
events or flip the kill switch: the loop is the one place effects happen. Settings come from the environment:
`OPERATOR_DB`, `OPERATOR_TRACES` (`off` to disable), `OPERATOR_ROOT`, `OPERATOR_CONCURRENCY` (companies handled at
once, default 4; one company's events always run in order), `OPERATOR_MODEL`.

Models (`OPERATOR_MODEL`): `dry-run` builds each agent's context and proposes nothing, for free. `openrouter`
calls a real model through any OpenAI-compatible API (OpenRouter by default; `LLM_BASE_URL` for another), one
call per agent turn, with the agent's tools offered as function calls. Copy `.env.example` to `.env` (git-ignored)
and set `LLM_API_KEY`; `LLM_MODEL` puts every agent on one model, otherwise each agent's registry entry names it.
Every proposal still goes through the policy check; cost and tokens of each call are in the trace.

## Market runs (Sim Hours operator contract v1)

`npm run door` connects out to Sim Hours' relay with `SIMHOURS_RELAY_KEY` (no public URL needed) and answers the
contract's five tools from `src/door.ts`: `describe` (health), `start_session`, `deliver`, `status` and `stop`.
The door only queues events and flips the kill switch; the loop in the same process does the work, on the market's
virtual clock. Each answer is stored by tool and key, so a retried call gets the first answer and nothing happens
twice. `stop` turns the kill switch on. The world token stays in memory, never on disk. Raw events go, redacted, to
`data/door/events.jsonl`. Event kinds with no handler yet are answered `ignored` and told to the owner.

The world (`src/world.ts`): at the first sync after `start_session`, the world's `tools/list` is read and saved to
`data/door/world-tools.json` (no token). Our tools are bound to the world's by name (mail, calendar, pipeline,
delivery, approvals) and each argument by name from the world's schema. The action log is the outbox: each done
action is pushed once, with its action key as the world's `idempotency_key`, retried with backoff, and the owner is
told after the last failure. Pending approvals go to the world's approvals tool; `approval.decided` comes back as the
owner's decision. Nothing is written while the kill switch is on. R15 (replacing R11) allows the market world's
mail only while a market run is open.

## Branches

- `main` is stable: every commit on it passes `npm run check`.
- New work goes on `feat/<topic>` (or `fix/<topic>`), branched from `main`.
- Merge back to `main` only when `npm run check` passes on the branch.
- Tag submission points on `main` (e.g. `interim`, `final`).
