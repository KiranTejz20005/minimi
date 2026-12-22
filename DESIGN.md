# DESIGN

## What it is

A chat agent with web search, a library of specialist tools, and a time-indexed memory of its own past conversations. It answers "Last Tuesday I asked about Postgres hosting — has pricing changed?" by finding what it said that day, re-checking those specific claims on the live web, and reporting what changed.

## How I read the problem

Every sample query has the same shape: a date reference, a past exchange, and "compare then with now". The hard parts are not "call a search API":

1. Map "Monday", "3 November", "last Tuesday" to the right stored exchange.
2. Know exactly what was claimed then, so it can be checked.
3. Be honest when there is no record, or the web doesn't confirm.

## How it works

![Architecture diagram: browser to HTTP layer to the six-step runTurn pipeline, with the LLM, search runner, digest queue and SQLite](docs/architecture.svg)

Code resolves date expressions into windows in the user's time zone, then retrieves matching past turns from SQLite (date window first, BM25 on topic second) or produces an explicit "no record" result. That goes in the prompt. One model loop runs with the tools, issuing independent searches in parallel and writing a cited answer. After the answer streams, a fast model extracts checkable claims (`subject, attribute, value, source, volatility`) and stores them, so a later "is that still true?" has exact targets.

## Decisions and why

- **Recall runs in code first, with a tool as the fallback.** Clear references to earlier chats are looked up before the model runs: no extra round-trip, and weekday arithmetic is always right. The rules favour precision, so unusual phrasing is left to the model, which can call `memory_search`.
- **Intent decides recall, not dates or verbs.** "What did the Fed say yesterday" is about the world; "what did you say yesterday" is about our chats (`src/agent/intent.ts`). The turn being answered, and the one a regenerate replaces, are always excluded.
- **Relevance is coverage, not a BM25 cutoff.** BM25 scores depend on how much is stored, so no fixed cutoff works for both 3 and 3,000 chats. A match must cover enough of the topic, weighted by word rarity; a weaker match that stands out is offered as "possible", never asserted.
- **Limits are enforced outside the model:** disabled tools, approvals, call, step and time budgets, repeated failures and repeated calls are checked in the loop and dispatcher.
- **One definition per tool.** `defineTool` derives the model's schema and the strict validation from the same zod shape. Slips with a single meaning (`"5"` for 5, `null` for "not given") are repaired; anything else is rejected with a precise message.
- **All tool schemas are sent, in a fixed order.** Choosing a subset per question would need a router and would break prompt caching. The cost is a longer cached prefix, and how well models choose among 36 tools has not been measured with a live model.
- **Library results are citable and reusable.** A tool returns `sources`; the dispatcher numbers them like search results. Tools that read only public data may set `cacheTtlMs` to share results between turns; tools that read the user's data may not. Any result is cut at 60,000 characters.
- **Library tools never take a URL for their API.** `requestJson` allows a fixed list of hosts and checks every redirect. Tools that do take an address (`read_feed`) use the SSRF-safe fetcher.
- **Errors have two readers.** The user gets the cause and what to do; the redacted original goes to an `error` trace. Error notices, stop placeholders and an answer being replaced are never shown to the model as things it said.
- **Exact arithmetic where it exists.** Whole-number expressions use BigInt; results that had to be rounded are marked with ≈.
- **Explicit miss.** If nothing is stored for the resolved date, the model is told so and must not treat the user's description as the record. This is what stops "the five tools we shortlisted" being invented.
- **Claims extracted at write time**, off the hot path, so verification starts from structured rows rather than re-reading old prose.
- **One loop, parallel calls, no router or planner.** Each extra model stage costs about a second and adds a place to be wrong.
- **Freshness is guaranteed in code.** Small models answer from stale training data, so a fresh-data question that gets no tool call is searched for by the agent (follow-ups rewritten into standalone queries). The final step withholds the tool so the loop always ends.
- **Citations are validated.** Any `[n]` that doesn't map to a source registered this turn is stripped.
- **Ambiguous dates produce candidates, not guesses**, and the answer states the date it used.
- **Three verdicts:** Changed, Unchanged, Could not verify. "Unchanged" requires a current source confirming the old value.
- **Time is injected** through one `Clock`, so dated queries are testable on a fresh install.
- **No framework, no vector DB.** One person's history is thousands of rows, queried by date; a date index plus SQLite FTS5 is enough and adds no key or latency. `node:sqlite` avoids native compilation (Node ≥ 22.13).

**Rejected:** memory only as a model tool (slower, less reliable); a planner/router stage (latency); embeddings + vector DB (overkill for date-anchored recall); LangChain-style frameworks (hides the loop I need to explain).

## Measured

Latency, real pipeline against the live LLM and live web search, cold search cache, median of 3 runs (`npm run eval:latency`; default free-tier NVIDIA NIM models, so a faster model will be faster):

| Query class | Model calls | First token p50 | Total p50 | Searches |
|---|---|---|---|---|
| No search | 1 | 1.0 s | 1.0 s | 0 |
| Recall only | 1 | 1.0 s | 1.0 s | 0 |
| One search round | 2 | 1.3 s | 1.7 s | 1 |
| Recall + verify (CRM example) | 4 | 8.9 s | 9.2 s | 3 |

The verify case is slow because it takes several model steps before the answer starts; first token ≈ total means the answer arrives in one burst after the last search step.

Correctness (`npm run eval`, scripted LLM and mock search, frozen clock, so this tests the pipeline's logic rather than model quality): **20/20** cases pass (recall, parallel searches, citations, no fabrication on both miss cases E7/E8, prompt-injection in results ignored); `npm test`: 54 tests, 31 of them date-resolution cases.

Recall and routing (`npm run eval:recall`, no model involved). `recall-heldout` was written by an agent that had not seen the code and was scored once, after the routing and automatic recall rules were frozen. The other two sets were used while tuning, so their higher scores are optimistic.

| Metric (held-out set) | Before | After |
|---|---|---|
| Recall requests recognised: precision / recall | 0.286 / 0.356 | 0.889 / 0.533 |
| Ordinary messages given a memory block they did not ask for | 0.533 | 0.040 |
| Forced search: precision / recall | 0.833 / 0.125 | 0.789 / 0.375 |
| Automatic recall: right records found / precision | 0.095 / 0.500 | 0.381 / 1.000 |
| `memory_search` with the same message: right records found | 0.647 | 0.667 |

The `memory_search` row was changed after seeing this set (weak matches are now returned, labelled as weak).

## Schema changes

`schema.sql` runs at every start and only adds. The latest additions are `tasks` (the to-do list) and `funding_verdicts` (what the model decided about a funding headline, so it is asked once). Existing databases need no manual step.

## Limits

- Automatic recall recognises about half of unusually phrased requests; the rest depend on the model calling `memory_search`, which has not been measured with a live model.

- `manage_tasks` has due dates but no notifications.
- One shared password at most (optional HTTP Basic); no per-user accounts. One process, one SQLite file.
- Retrieval is lexical with stemming and a small synonym list. When a clear recall request finds nothing, a fast model suggests related words once; a recall with no shared or related words can still miss.
- Claims are model-extracted and can miss or mis-scope one; the raw answer is always passed alongside as the fallback.
- Pages that render prices only via JavaScript may come back without the number; the agent then says "could not verify".
- In the live CRM run the model chose 3 searches for 5 tools; the cap allows more, but nothing forces one search per tool.
- Search is Tavily with a best-effort keyless fallback.

## With another week

Embedding fallback for undated fuzzy recall; a deterministic one-search-per-entity fan-out for "check each of these"; stream a status line earlier in multi-step turns; scheduled re-checks of high-volatility claims; editable, user-visible memory; Postgres and real per-user auth.
