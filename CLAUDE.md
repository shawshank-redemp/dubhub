# Fresh Trivia Engine

## What this is
A pipeline that turns finished cricket matches into fact-checked multiple-choice trivia questions,
each with a predicted difficulty score, ready to be served to a swipe-style trivia feed.
Besides MCQs, it builds dubdub-style game formats (Pair It, Lifeline) from the same verified facts
(see "Output formats").

Built as a portfolio project for dubdub (a Bengaluru trivia/puzzle app). Their feed ranks questions by
difficulty, but a brand-new question has no play data yet. This project fills that gap: fresh,
verified questions that come with a difficulty estimate before anyone has played them.

The audience is backend engineers who value measurable results and simple systems.
Prefer simple, boring, well-explained solutions over clever ones. Every stage must produce numbers.

## Stack
- TypeScript on Node 20+, ES modules (`"type": "module"`), run with `tsx`
- Zod for every data shape (API responses, LLM outputs, DB rows)
- Hono for the HTTP API
- SQLite (better-sqlite3) for storage; keep the schema portable to Postgres
- Redis + BullMQ for the job queue and the serving cache
- LLMs through the `openai` npm SDK against OpenAI-compatible endpoints:
  - Gemini (free tier) for fact extraction, question writing and checking
  - Groq (free tier) for the difficulty panel (3-4 different small open models)
  - Provider, base URL, key and model name all come from env vars, never hard-coded
- k6 for load testing
- React (Vite) single page for the demo: dark, card-based style that fits dubdub's feel.
  Original layouts only (no copied dubdub screens or assets), and no player photos.

## Data source
- cricketdata.org API, base `https://api.cricapi.com/v1`, key in `CRICKETDATA_API_KEY`
- Free plan: 100 calls/day. Never fetch the same match twice.
- Every raw response is cached to `data/raw/<matchId>.json` and read from disk if present.
- Field names in docs may not match reality: inspect a real response before writing parsers,
  then validate it with a Zod schema.

## Pipeline
```
scorecard -> extract facts -> write MCQ -> check 1: format -> check 2: correctness -> check 3: duplicate -> difficulty score -> store
```
1. **Extract facts** (LLM): scorecard -> small, checkable facts, each with the source snippet it came from.
2. **Write question** (LLM): one fact -> one MCQ. 4 options, `answerIndex` 0-3, category, factId.
3. **Check 1, format** (code only, Zod): exactly 4 options, all distinct, valid answerIndex. Runs first because it is free.
4. **Check 2, correctness** (LLM, separate call): gets the source snippet + question WITHOUT the answer,
   answers it independently, may return "ambiguous". Keep only if it picks the same answerIndex.
5. **Check 3, duplicate** (embeddings): cosine similarity against the existing bank; above threshold -> reject.
6. **Difficulty** (Groq panel): 3-4 small models answer from memory, no source. difficulty = share that got it wrong (0-1).
   Never rejects anything.
7. **Store**: accepted questions in `questions`; rejected ones in `rejected` with reason
   (`bad_format | wrong_answer | ambiguous | duplicate`). Never silently drop.
8. A failed question gets one retry from the same fact, then is logged as rejected.

## Output formats
All formats are built only from verified facts (facts that passed the snippet check and whose MCQ
passed the correctness check). Built in Phase 3, not before.
1. **MCQ**: the `Question` above.
2. **Pair It**: a title ("Match the <match> performances") + 4 player <-> stat pairs.
   Checks (code): every pair comes from a verified fact (store its factId), and no two pairs share
   the same stat value, so each player has exactly one matching stat.
3. **Lifeline** (optional): a player name + one clue built from a verified fact (store its factId).

## Schemas
Defined in `src/schemas.ts`. `Fact`, `Question`, `RejectReason`. Use `answerIndex`, not answer text.
`PairIt` and `Lifeline` are added in Phase 3.

## Engineering layer (after the pipeline works end to end)
- Each pipeline stage becomes a BullMQ worker; jobs are idempotent (re-running a match creates no duplicates).
- Rate limiter per provider (free tiers have strict requests/minute limits); retries with exponential backoff.
- Crash-safe: killing a worker mid-run and restarting loses no work and duplicates nothing.
- Cost: log input/output tokens for every LLM call; compute cost at paid list prices.
  Optimise with a smaller checker model, caching identical calls, batching facts.
- Serving: `GET /questions?category=cricket&difficulty=0.6&limit=20`, Redis cache in front of SQLite.

## Metrics to record (write them to `metrics/` as JSON after each run)
- Verification pass rate, and rejects by reason
- Duplicate rate
- Tokens and cost per 100 questions (before and after optimisation)
- Time from scorecard fetched to questions stored (p50, p95)
- Throughput: questions/min at 1, 5, 10 workers
- Checker accuracy on the golden set (planted errors caught, false rejections)
- Correlation between predicted difficulty and real playtest answer rates
- API: requests/sec and p95 latency, with and without Redis cache (k6)

## Golden set
`eval/golden.json`: ~50 hand-written questions for one match, ~10 deliberately wrong
(bad answer key or two correct options). `npm run eval` runs the checker on it and reports catches / false rejections.

## Build phases
1. Setup, schemas, cricket ingest with disk cache
2. Fact extraction + question writing (one match, printed to console)
3. Checks 1-3 + rejected table + one retry; Pair It and Lifeline formats from verified facts
4. Golden set + eval script
5. Difficulty panel
6. SQLite storage + Hono API + demo page that logs answers
7. BullMQ workers, rate limiting, retries, crash safety
8. Cost logging and optimisation
9. Redis serving cache + k6 load test
10. Metrics report + README with architecture diagram and all numbers

Do one phase at a time. At the end of each phase: everything runs, and there is a short note in
`NOTES.md` on what was built, why, and what was measured.

## Working rules
- Before writing code for a phase, explain the plan in plain language and wait for approval.
- After a phase, explain what each new file does so the author can defend it in an interview.
- Keep functions small; no frameworks beyond the stack above without asking.
- Never commit secrets. `.env`, `node_modules`, `data/raw` stay in `.gitignore`.
- Git commits: plain messages only. No "Co-Authored-By", "Generated with" or any AI attribution lines,
  in commit messages or PR descriptions.