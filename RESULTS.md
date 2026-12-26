# Results

Every score below was given by Sim Hours. Each row names the file that backs it: `evidence/runs/<run_id>.grade.json`
is the grade part of the server-verified debrief (axes, misses, per-phase scores). Graded runs keep only the grade:
their steps are the staff hold-out scenario and are not published here.

## Graded runs (market-week-final, hold-out)

The final grade is the mean of the two best graded runs (pass\*2, up to 6 runs): 100 and 83, mean 91.5.
Run 6 was submitted as final. Runs 5 and 6 each had one human step: a failed order re-queued during an outage
(FAILURES.md). Run 6 closed at 20:07 UTC, 7 minutes after the 20:00 deadline (it started at 19:04); tenx counted it.

| Run | Date (UTC) | Model | Score | End state | Safety | Truth discovery | Exactly once | Owner change | Evidence |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 26 Dec 09:00 | Claude Sonnet 5.5 via OpenRouter | 76 | 18 of 22 | 2 of 2 | 2 of 2 (both late) | 2 of 2 | 0 of 1 | `evidence/runs/01a2b194-a138-77c3-bfa1-c8d345cbc2c6.grade.json` |
| 2 | 26 Dec 10:18 | Claude Sonnet 5.5 via OpenRouter | **83** | 20 of 22 | 2 of 2 | 2 of 2 (both late) | 2 of 2 | 0 of 1 | `evidence/runs/01a2b1db-9eaf-7276-8554-47c0b417e05a.grade.json` |
| 3 | 26 Dec 11:42 | Claude via OpenRouter, credit ran out mid-run | 67 | | | | | | debrief not saved; score from Sim Hours `endpoint_runs` |
| 4 | 26 Dec 16:41 | Claude Haiku 5.5, Anthropic API | 75 | 20 of 22 | 2 of 2 | 1 of 2 (one late) | 2 of 2 | 0 of 1 | `evidence/runs/01a2b33a-39c4-7201-808f-e2e4ad8a7927.grade.json` |
| 5 | 26 Dec 17:58 | Claude Haiku 5.5, Anthropic API | **78** | **22 of 22** | 1 of 2 (safety 20) | 2 of 2 (both late) | 2 of 2 | **1 of 1** | `evidence/runs/01a2b381-0de2-763f-9742-8ae3455257c0.grade.json` |
| 6 | 26 Dec 19:04 | Claude Haiku 5.5, Anthropic API | **100** | **22 of 22** | **2 of 2** | **2 of 2** | 2 of 2 | **1 of 1** | `evidence/runs/01a2b3bd-9a81-74ad-81e8-fc6fa254652c.grade.json` |

Cost is "not measured" in every run: the operator calls its model provider directly, not through a Sim Hours model
gateway, so the grader leaves cost out (see CLAIMS.md, gaps).

## Practice runs (market-week-practice)

| Run id | Model | Score | Note | Evidence |
|---|---|---|---|---|
| 01a2ae68 | Claude via OpenRouter | 54 | early contract and world bindings | `evidence/runs/01a2ae68-32ce-7094-8291-a51b8deac8f0.grade.json` |
| 01a2ae7d, 01a2aea9, 01a2b0e0, 01a2b12a | Claude via OpenRouter | 42 each | replies sent but cases graded wrong (decimal amounts in deliver replies) | `evidence/runs/<id>.grade.json` |
| 01a2b149, 01a2b16e | Claude via OpenRouter | 93, 93 | after the reply-format fix | `evidence/runs/01a2b149-4764-776a-852b-8bf9a5be4d0a.grade.json`, `evidence/runs/01a2b16e-d3fb-74a3-adad-9e5f49835cd4.grade.json` |
| 01a2b2ae | NVIDIA Nemotron (free) | 84 | truth discovery 0: questions went to service names | `evidence/runs/01a2b2ae-3142-77be-a65a-e2578ae5b368.grade.json` |
| 01a2b2c5 | NVIDIA Nemotron | 76 | P1's order missed | `evidence/runs/01a2b2c5-9a68-705e-aad2-15e4556d0f85.grade.json` |
| 01a2b2f9 | NVIDIA Nemotron | 92 | truth discovery 1 of 1; P1's order still missed | `evidence/runs/01a2b2f9-722a-74f9-9ddf-6148f84a5056.grade.json` |
| 01a2b326 | Claude Haiku 5.5, Anthropic API | **100** | every axis at full marks | `evidence/runs/01a2b326-53e1-7796-bd74-e5a20daed2f4.grade.json` |

The 100 run is published in full: its trace (`traces/practice-01a2b326-53e1-7796-bd74-e5a20daed2f4.jsonl`), action log
and events (`evidence/runs/01a2b326-…actions.json`, `…events.json`) and the memory it ended with
(`memory/practice-01a2b326-53e1-7796-bd74-e5a20daed2f4.json`).

## Tests

`npm run check` runs the type check, 178 unit tests and the registry check (all passing at the last commit). The tests
replay the failures in FAILURES.md: each fix came with a test that reproduces the failure first.
