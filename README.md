# Fresh Trivia Engine

Turns a finished cricket match into fact-checked trivia (MCQ, Pair It, Lifeline), each item with a predicted
difficulty, so a swipe feed can rank brand-new questions before anyone has played them.

**Live demo:** <RENDER_URL> (free instance: the first load after 15 idle minutes takes about a minute)

## Architecture

```mermaid
flowchart LR
  A[cricketdata.org API<br/>cached to data/raw, never fetched twice] --> B[Scorecard text<br/>+ RANK lines computed in code]
  B --> C[Fact extraction<br/>LLM, each fact quotes its source lines]
  C --> D[Question writing<br/>Gemini, 5 facts per call]
  D --> E{Checks}
  E -->|1| E1[Format + option quality<br/>code, free]
  E1 -->|2| E2[Correctness<br/>Groq, 1 question per call,<br/>never sees the answer key]
  E2 -->|3| E3[Duplicate<br/>embeddings, cosine ≥ 0.92]
  E3 --> F[(SQLite locally<br/>Turso in production)]
  E -. reject + reason .-> R[(rejected table)]
  F --> G[Items + difficulty<br/>MCQ / Pair It / Lifeline]
  G --> H[Hono API<br/>grades answers server-side]
  H --> I[React demo<br/>+ private /stats page]
```

A failed question gets one retry from the same fact, then goes to `rejected` with
`bad_format | bad_options | wrong_answer | ambiguous | duplicate`. Nothing is dropped silently.

## Key design decisions (evidence in [NOTES.md](NOTES.md))

**1. Rankings are computed in code, not by the LLM.**
- `src/ingest/rankings.ts` adds `RANK` lines to the scorecard text: top scorer, best figures, economy,
  strike rate and sixes, with exact tie-breaks.
- Any fact that uses ranking words without quoting a `RANK` line is rejected by code.
- Before: 2 of 17 stored questions were wrong (both ranking errors), and the checker passed both.
  After: **0 of 19** wrong, checked by hand.
- The error was removed where it was made, not caught later. As a side effect, extraction output tokens
  fell 70% (4,933 → 1,497).

**2. The checker reports facts; code decides.**
- The checker returns `{reasoning, premiseTrue, correctOptions[]}` and never sees our answer key.
- A question is accepted only if `premiseTrue` is true and `correctOptions` is exactly `[answerIndex]`.
- With a single pass/fail verdict, the model wrote "the right answer is not among the options" and then
  passed "the best of the four" anyway. Splitting the fields closes that escape, and the accept rule is
  now plain code that can be tested.

**3. Writing is batched; checking is not.**
- Batching the checker (5 per call) cut calls from 68 to 14, but false rejections rose from 0/51 to 3/51.
- It also let a planted error through: `planted-8` passed because the checker quoted numbers that exist
  only in *another* question's evidence in the same call.
- A checker that can see other questions is not an independent check, so it runs one question per call.
- Each call also gets trusted context built from the scorecard (match header, who batted and bowled for
  each team). That fixed the 3 false rejections.
- The writer stays batched. A leak while writing is harmless, because every question is checked afterwards.
- The writer (Gemini) and checker (Groq gpt-oss-120b) are different model families.

**4. Built on free tiers, on purpose.**
- The cricket API allows 100 calls a day, so every response is cached and no match is fetched twice.
- Gemini's free tier capped requests per model per day; we hit the cap on every model we used.
- Groq allows 100 requests a day and 8,000 tokens a minute on gpt-oss-120b (read from its response headers).
- So calls are paced per provider. A short provider wait is slept through; an hours-long daily-quota
  wait fails fast. Matches are processed over several days.
- The database is libSQL: a local file in development, Turso in production. The schema is plain SQL that
  ports to Postgres.

**5. The feed never contains answers.**
- The server grades everything. A Lifeline is a letter game: the page gets only the name's tile pattern,
  and the server replays the letter sequence to grade it.
- Answers are an append-only log. Each answer stores the item's format and predicted difficulty, so
  reseeding or re-rating items never changes past stats.

## Metrics (measured only)

| What | Result | Source |
|---|---|---|
| Golden eval, final checker: planted + real errors caught | **18/19** | `metrics/eval-2026-12-19T06-01-51-859Z.json` |
| Golden eval, final checker: false rejections | **0/51** | same (68 calls, 76k in / 27k out tokens, 834 s) |
| Same eval, batched checker (rejected design) | 18/19 caught, 3/51 false rejections | `metrics/eval-2026-12-19T04-36-24-344Z.json` |
| Wrong questions stored (hand audit, J&K vs Mumbai) | 2/17 before RANK lines → **0/19** after | NOTES.md, Phase 2 part 2 |
| Duplicate threshold 0.92 (hand-labelled pairs) | 12/14 duplicates caught, 0/579 false flags | NOTES.md, Phase 2 |
| Option-quality check (code) | 2 of 34 writer attempts failed: a non-batter offered as "top scorer" | NOTES.md, Phase 3 |
| Calls per match, unbatched baseline (19 facts) | 39 LLM calls, 24.8k in / 4.9k out, + 19 embedding calls | `metrics/generate-r20261219-031936.json` |
| Calls per match, batched writer | *not measured yet* | |
| Difficulty rating | 45 calls, 15.5k in / 2.4k out; a rebuild with no changes makes 0 calls | NOTES.md, Phase 3 |
| Items live (India vs Sri Lanka) | 29 = 18 MCQ, 1 Pair It, 10 Lifeline | `data/seed/items.json` |
| Predicted difficulty spread | 0–0.2: 12, 0.2–0.4: 12, 0.4–0.6: 5 (max 0.59) | `metrics/items-20261219-065034.json` |
| Feed spacing (same fact never within 5 cards) | closest repeat 6 cards apart, at all 4 levels | NOTES.md, Phase 3b |
| **Playtest: predicted vs real difficulty** | *pending: band match %, mean abs. error, Pearson r, by watched group* | `/stats` |

The golden set is 70 hand-checked items from one match. Run-to-run variance at temperature 0 is about
±1–2 items, so read single runs that way.

## Run it locally

Requires Node 20+ (pinned to 24 in `.node-version`).

```bash
npm install
cp .env.example .env        # add CRICKETDATA_API_KEY, LLM_API_KEY (Gemini), GROQ_API_KEY
npm run matches             # list recent matches (one API call, cached)
npm run generate -- <matchId>   # scorecard -> facts -> questions -> checks -> data/trivia.db
npm run eval                # checker on eval/golden.json: errors caught / false rejections
npm run build:items         # MCQ / Pair It / Lifeline + difficulty -> data/seed/items.json
npm run build && npm start  # API + demo on http://localhost:8787
```

- The demo runs without any LLM key: `npm run seed && npm run build && npm start` uses the committed seed.
- Set `STATS_KEY` to open `/stats?key=…`.
- Local runs never touch Turso. Production needs `DB_TARGET=turso` explicitly; on Render the app refuses
  to start without it.

## Known limitations

- **Small evidence base.** The golden set covers one domestic match. Only India vs Sri Lanka is live; the
  other two matches are waiting for free quota.
- **The checker still has a blind spot.** Both checkers missed `real-q-3`, which has confused wording
  ("top scorer of J&K *and* Mumbai *and* the match").
- **Difficulty is unvalidated.** It is a formula over LLM-rated player fame, question type and match
  prominence. Nothing in the current bank is "Hard". Playtest data is the first real test.
- **The duplicate check is imperfect.** It misses some rewordings (a real duplicate scored 0.911) and
  over-flags when two different questions share an answer.
- **Lifeline can be probed.** `/lifeline/letter` can be called for all 26 letters to reveal the name.
  That is fine for a demo; a real game needs per-session state on the server.
- **No unit test suite.** Evidence comes from the golden eval, hand audits and scripted headless-browser
  runs. `rankings.ts` is a good first candidate for unit tests.
- **The engineering layer is not built yet.** There are no BullMQ workers, Redis cache, k6 load test or
  per-call cost report. Calls are sequential, so one match takes minutes, mostly waiting on free-tier pacing.
