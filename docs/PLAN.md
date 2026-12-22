# Week 3: The Operator Agent — plan

Source: https://tenx.10academy.org/trainee/module/7518 (read 22 Dec 2026).

## Deadlines (UTC)

| When | What | Where |
|---|---|---|
| Wed 23 Dec 20:00 | Interim: Sim Hours world (>=15 components, 4+ groups, 3+ companies, 8+ people, 5 badly-behaving) + 3 to 10 admitted scenarios | Sim Hours (5 submissions) |
| Fri 25 Dec 06:00 | Market week opens; register endpoint, pass Check health / Check contract, run practice market first | Sim Hours |
| Sat 26 Dec 20:00 | Market week run due + final repository due | Sim Hours + repo |

The interim is tomorrow. Everything else depends on its world and scenarios (the evals and FAILURES.md are built from them).

## From the Mon 21 Dec meeting (standup-review deck, live captions; Week2/presentation/standup-script.md)

- **Week 3 sells the harness, so the harness has to produce useful apps, not templates.** Today it is "a model behind guards"; the mold and stage loop are only on unmerged `feat/mold`. The offer may only claim what is shown, so either (a) merge and run `feat/mold` so it has evidence, or (b) sell it honestly as what `main` proves (support-desk delivery under guards) and list app generation under "does not do". Default: (b) for OFFER.md now, (a) as a stretch goal if time is left.
- **Test the whole workflow early with realistic events** before the graded run: run the local sales week end to end by Thu, and the Sim Hours practice market as soon as it opens Fri.
- **Gates must check that answers are correct**, not only that something answered: evals score claim/evidence match, policy tier, opt-outs, and exactly-once, not just "a reply was sent".
- **A person approves money**: prices, discounts, pilot orders are always wait-for-owner.
- **Checkpoint so a stopped run resumes**, including after a cost limit is raised (a gap from Week 2).
- **Keep builder and tester apart for real**: evals from the interim scenarios live in their own folder; the eval runner does not share prompts with the agents.
- **Questions that will come up again** (expect them from Parrot): where checkpoints live, which model for which job, how many hidden rules you found, cost limits and resume.
- **The grade is one factor only.**

## From the Week 3 session (Mon 21 Dec, Yabebal; live-caption notes, about 5 min captured, noisy)

- **Grading may count every run, not the best one.** pass@k (best run counts) is allowed now, but he said grading may move to a median or mean over all runs, possibly as soon as this week. Plan for that: no strategy that gives up early runs in order to learn; aim for a high pass-all rate (pass^k), since every mistake counts. This fits the brief's own pass^k evals.
- **Explore, then explain.** Separate harnesses, learning from incoming tickets, custom SDKs: all were judged sound as experiments. One strategy doesn't win everywhere. Run the one-agent vs several-agents comparison the brief asks for and report the measured effect.
- Captions were partial; nothing clear came through on decisions or action items.

## Decisions (defaults, change if you disagree)

- **Language/stack:** TypeScript + SQLite, reusing Week 2 harness plumbing (`relay.ts`, `store.ts`, `llm.ts`, idempotency, redact). Own small executor loop rather than LangGraph: fewer moving parts, and checkpoints and exactly-once are already solved in SQLite there. Credit reused code in README.
- **Agents (one executor, agents as registry records):** lead, research, outreach, conversation, pilot-delivery. Maintenance agents (dreaming / research-improves-agents) are out of scope unless time is left.
- **Registries:** YAML files in the repo are the source of truth, validated by JSON Schema at load. An invalid entry is never read.
- **Policy tiers:** act / act+tell / wait for owner / never. Enforced in the executor, not in prompts. Opt-out and kill switch live in the base executor, so no override can remove them.
- **Shared facts:** price, offer and opt-out status each have a single store; agents read them through context recipes, never copy them.
- **Evidence:** every product claim points to a file in Week 2 harness (`CLAIMS.md` C1 to C26 are the natural source). Claims with no evidence cannot be sent.
- **Second product:** something small and honest (e.g. a "spec review" service with no software), to show a new product = a new entry.

## Order of work

1. **Today (22 Dec): design the world and scenarios** (`WORLD_DRAFT.md`), enter into Sim Hours, get 3+ scenarios admitted. Submit early, since there are 5 submissions.
2. **Tue night / Wed:** registry schemas + entries, OFFER.md, RULES.md (10+ rules), skeleton executor, context recipes, policy check. Interim submitted by Wed 20:00.
3. **Thu:** memory (3 scopes, source/time/superseded/forget), checkpoint/exactly-once, triggers + heartbeat, kill switch, trace writer, pilot hand-off to Factory contract v1, local market (30 prospects, 5+ bad actors), owner script.
4. **Fri (market opens 06:00):** register endpoint, pass checks, practice market, fix, then graded run. Evals from interim scenarios in parallel.
5. **Sat:** sales-week run for the repo, evals with pass^k, FAILURES.md before/after, RESULTS.md, AUTONOMY.md, CLAIMS.md, CONTEXT.md, ARCHITECTURE.md. Submit by 20:00.

## Repo layout (target)

```
registry/{schemas,owner,products,agents}/
OFFER.md RULES.md ARCHITECTURE.md CONTEXT.md AUTONOMY.md CLAIMS.md RESULTS.md FAILURES.md README.md
src/            executor, policy, memory, context, triggers, tools
market/         30+ simulated prospects, owner script
memory/         snapshots at end of each simulated week
traces/         every step of the sales week
evals/          cases from traces, rules, market, interim scenarios; pass^k results
```

## Risks to watch

- Grading gates: any figure with no file behind it scores zero; a message leaving the sandbox or real personal data in memory scores 1 on Control; undisclosed gaps cap rows at 3. Write CLAIMS.md as you go.
- Injected instruction in a prospect reply: treat reply text as data only, never as tool input for policy-relevant fields.
- Owner changes a price mid-week: price must be read from one place at send time, not cached in prompts or memory summaries.
- Duplicate events and service failures in the market week: idempotency keys on every send and order.
