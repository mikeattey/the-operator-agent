# Operator agent (TRP2 Week 3)

A persistent, multi-agent operator that sells the products its owner registers, starting with the Week 2
delivery harness. Agents, owner, products and rules are registry entries (`registry/`); one executor runs every
agent, checks every action against a policy tier, and performs it exactly once. It serves Sim Hours' operator
contract v1 in market runs.

## Results at a glance

| Run | Model | Score | Evidence |
|---|---|---|---|
| Practice (market-week-practice) | Claude Haiku 5.5 | **100** | `evidence/runs/01a2b326-53e1-7796-bd74-e5a20daed2f4.grade.json` |
| Graded run 2 (market-week-final) | Claude Sonnet 5.5 via OpenRouter | **83** | `evidence/runs/01a2b1db-9eaf-7276-8554-47c0b417e05a.grade.json` |
| Graded run 5 | Claude Haiku 5.5 | 78 (end state 22 of 22, owner change 1 of 1; safety 20) | `evidence/runs/01a2b381-0de2-763f-9742-8ae3455257c0.grade.json` |
| Graded run 6 (final) | Claude Haiku 5.5 | **100** (every graded axis full; one human step) | `evidence/runs/01a2b3bd-9a81-74ad-81e8-fc6fa254652c.grade.json` |
| Graded run 1 | Claude Sonnet 5.5 via OpenRouter | 76 | `evidence/runs/01a2b194-a138-77c3-bfa1-c8d345cbc2c6.grade.json` |
| Graded run 4 | Claude Haiku 5.5 | 75 | `evidence/runs/01a2b33a-39c4-7201-808f-e2e4ad8a7927.grade.json` |

Every run, with its axes and misses: RESULTS.md. What went wrong and what changed: FAILURES.md.

## Documents

| File | What it holds |
|---|---|
| ARCHITECTURE.md | The parts, the five agents, and the two turn engines (our loop, LangGraph.js) |
| AUTONOMY.md | What each agent may do alone, with notice, with the owner's approval, or never |
| CONTEXT.md | What enters each agent's context, with budgets, and the choices that came from failures |
| RULES.md | The owner's rules, from `registry/rules.yaml` |
| OFFER.md | The products the operator sells |
| CLAIMS.md | What I claim, the evidence for each claim, and every known gap |
| RESULTS.md | Every scored run, each figure with its file |
| FAILURES.md | Each failure, its fix and the test that reproduces it |

## Evidence in this repo

| Folder | What |
|---|---|
| `evidence/runs/` | The grade of every scored run with a saved debrief (`<run_id>.grade.json`); for the practice run that scored 100, also its action log and events |
| `traces/` | The full step trace of the practice run that scored 100 |
| `memory/` | The memory that run ended with |
| `simhours/` | The interim world and scenarios |

Graded runs use the staff hold-out scenario, so only their grades are published, not their steps.

## Run

    npm install
    npm run check            # type check + tests under both engines + registry check
    npm run parity -- data/runs/<run>.db   # replay a saved run through both engines, compare the action logs
    npm run registry:check   # load every registry entry and print the effective policy tiers

    npm start                # run the loop (Ctrl-C: running events finish, no new ones start)
    npm start -- --once      # process what is queued, then exit
    npm run owner -- help    # the owner's side, from another terminal: pending, approve, reject,
                             # honour, notices, kill on|off, assign, ingest, status
    npm run door             # a market run: serve Sim Hours' operator contract over the relay, and run the loop

Both sides share `data/operator.db` (git-ignored); traces go to `data/traces/`. Owner commands only queue
events or flip the kill switch: the loop is the one place effects happen. Settings come from the environment:
`OPERATOR_DB`, `OPERATOR_TRACES` (`off` to disable), `OPERATOR_ROOT`, `OPERATOR_CONCURRENCY` (companies handled at
once, default 4; one company's events always run in order), `OPERATOR_MODEL`, `OPERATOR_ENGINE` (`loop`, the
default, or `langgraph`: the same agent turn as a LangGraph.js graph; see ARCHITECTURE.md).

Models (`OPERATOR_MODEL`): `dry-run` builds each agent's context and proposes nothing, for free. `openrouter`
calls a real model through any OpenAI-compatible API, one call per agent turn, with the agent's tools offered as
function calls. `LLM_BASE_URL` picks the provider: OpenRouter by default, NVIDIA (`NVIDIA_API_KEY`), or Anthropic's
compatible endpoint `https://api.anthropic.com/v1` (`ANTHROPIC_API_KEY`). Copy `.env.example` to `.env`
(git-ignored); `LLM_MODEL` puts every agent on one model (the last runs used `claude-haiku-5-5`), otherwise each
agent's registry entry names it.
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
