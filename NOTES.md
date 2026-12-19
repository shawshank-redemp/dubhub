# NOTES

## Phase 4: Scale and cost (2026-12-19, branch phase-4)

### What was built
- **Queue** (`src/queue/`): BullMQ on local Redis (`trivia-redis` container, port 6380, append-only file on).
  Stages are `ingest -> extract -> write (batches of 5 facts) -> check (one question per job) -> store`, one queue each.
  `npm run worker` starts a process that runs all stages (`WORKER_STAGES` and `WORKER_CONCURRENCY` can narrow it).
- **Idempotency**: every job has a deterministic id (for example `check__<candidateId>`), so adding the same
  job again is a no-op while it is queued. Each stage then does the same 4 steps:
  read state -> skip what is already recorded -> write all effects in one DB transaction -> enqueue the next jobs.
  Facts, candidates and questions use `INSERT OR IGNORE` on fixed ids; rejects use `INSERT ... WHERE NOT EXISTS`;
  status changes are guarded (`WHERE status = 'written'`). Store takes a per-match Redis lock
  (`SET NX PX` + compare-and-delete) around "duplicate check -> insert", so two workers can't both store near-twins.
  The rule is that **effects happen exactly once and LLM calls happen at least once**: a job killed after
  its LLM call but before its commit redoes the call.
- New tables: `pipeline_matches` (one row per ingested match), `candidates` (one row per question attempt, with
  status `written | checked | rejected | accepted | lifeline_only`), `llm_calls` (tokens and API time of every call).
- **Rate limiter** (`src/queue/pacer.ts`): one "next call at" time per provider in Redis, updated by Lua scripts
  that use Redis's clock, so all workers share one budget. `wait` reserves the next slot
  (Gemini 1 call / 4 s, Groq 1 call / 2 s). After each Groq call its tokens are **charged**: the provider stays closed
  for `tokens / 8000` minutes more. A 429 **pushes** the provider closed for its retry-after for every worker.
  Retries: the client retries 429/5xx in process (it honours retry-after); if that fails, BullMQ retries the job
  (5 attempts, exponential backoff from 2 s).
- **Mock LLM** (`LLM_MOCK=1`, `src/llm/mock.ts`): fake replies that pass the real checks, lognormal latency
  (medians extract 9.2 s, batched write 3.5 s, check 1.2 s, embed 0.4 s; taken from real runs), 5% 429s,
  5% bad replies. Used only for crash and throughput tests.
- Tools: `npm run test:crash`, `npm run bench:queue`, `npm run cost`, `npm run extract:only`.
  The tests use their own Redis key prefix (`QUEUE_PREFIX=crash|bench`) and DB files, so they can't touch the real queue.

### Bug found while measuring: Groq token budget overshoot (two fixes)
The free-tier benchmark measures each provider's busiest 60 seconds against its limit, and it caught the limiter
overshooting Groq's 8,000 tokens/min:
1. **28,981 tokens in the busiest minute.** The token wait used `max(next, now + wait)`, so calls that finished
   together shared one wait instead of adding up. Fix: `charge` adds (`next = max(next, now) + wait`);
   a 429's retry-after still uses `max`.
2. **Still 12,134 in the first minute** (steady state after that was ~7,400/min, under the limit). Jobs that start
   together reserve their slots before any call has finished, so before any tokens are charged. Fix: a Groq slot now
   books the call's estimated tokens (prompt characters / 4 + 300 for the reply); after the call only the
   difference is charged.
Result after both fixes (10 workers, 3 matches, free-tier limits): Groq's busiest minute **7,193 tokens / 8 calls**
(limit 8,000); Groq tokens per clock minute over the run ranged 4,700-6,500. Gemini (1 call / 4 s): 16 call starts in its
busiest 60 s, which is a window-edge effect of 4 s spacing (15-16 fit). Embedding calls are not paced (separate quota).
The one-worker real India run was mostly unaffected (few calls in flight). The paid-like throughput runs below set
1,000,000 tokens/min, where the token wait is under 60 ms, so they are not affected by these fixes either.

### Crash safety (`npm run test:crash`, MOCK LLM)
3 matches, two worker processes A and B (concurrency 2 each). When at least 15 questions exist and A is running
at least 2 jobs, the script sends A `SIGKILL` (no cleanup) and restarts it. BullMQ sees A's jobs as stalled
(lock 10 s) and runs them again. Then it checks 15 invariants and re-adds all 3 matches.

| Run | Jobs active in A at kill | Facts | Questions | Rejected | Pending left | Duplicate rows | Re-add: new rows / new LLM calls |
|---|---|---|---|---|---|---|---|
| 1 | 4 (write, 2 check, store) | 60 | 52 | 10 | 0 | 0 | 0 / 0 |
| 2 | 4 (2 write, 2 check) | 60 | 52 | 8 | 0 | 0 | 0 / 0 |
| 3 (after pacer fix 1) | 5 (extract, 2 write, 2 check) | 60 | 53 | 9 | 0 | 0 | 0 / 0 |
| 4 (after pacer fix 2) | 4 (2 write, 2 check) | 60 | 53 | 8 | 0 | 0 | 0 / 0 |

Invariants include: every fact ends in exactly one outcome; no fact, question or candidate id twice; no two stored
questions with the same text; every candidate decided; each killed job finished; and no LLM call label recorded
twice. Caveat: a call cut off by the kill is never written to `llm_calls`, so the real cost of a crash is up to
one extra LLM call per job in flight. The test can't see those calls.
Files: `metrics/crash-test-2026-12-19T07-25-24-048Z.json`, `...07-46-02-015Z.json`, `...08-37-47-592Z.json` (runs 3 and 4 were 74 s and 52 s; run 3's file was deleted when I reran after fix 2; its numbers are from the console log).

### Throughput (MOCK LLM numbers, not real model speed)
15 matches (3 cached scorecards x 5 copies, about 264 questions), all enqueued at once. "Paid-like" limits mean
1 call / 60 ms per provider. Time is from match ingest to question stored.

| Workers | 5% mock 429s: q/min | p50 / p95 | 429 retries | no 429s: q/min | p50 / p95 |
|---|---|---|---|---|---|
| 1 | 26.8 | 275 s / 563 s | 36 | 36.5 | 221 s / 409 s |
| 5 | 72.7 | 111 s / 205 s | 34 | 164.3 | 51 s / 90 s |
| 10 | 82.5 | 121 s / 170 s | 38 | 281.8 | 34 s / 53 s |

- Without 429s, throughput scales almost linearly (1 -> 10 workers = 7.7x): the work is waiting on I/O.
- With 429s, 5 -> 10 workers adds little. Each 429 closes the provider for **all** workers for its retry-after
  (mock: 1-3 s), and about 36 of them in a run of ~600 calls add up. That is the right behaviour on a real
  provider (hammering after a 429 gets you blocked), so the cost of 429s grows with the worker count.
- An earlier 6-match run showed 10 workers slower than 5 (59 vs 67 q/min). That workload was too small:
  6 extractions of ~9 s each gate everything. Discarded; the 15-match runs above replace it.
- **Free-tier limits** (Gemini 1/4 s, Groq 1/2 s and 8,000 tokens/min), 10 workers, 3 matches:
  **53 questions in 629 s = 5.1 q/min**, scorecard -> stored p50 344 s, p95 603 s, 8 mock-429 retries.
  (Before the limiter fixes, the same run did 22.3 q/min, by breaking the token limit.)
  So on the free tier, more workers don't help: the provider limits are the bottleneck.
Files: `metrics/bench-queue-2026-12-19T08-03-07-580Z.json` (5% 429s), `...08-13-00-541Z.json` (no 429s), `metrics/bench-queue-free-2026-12-19T08-36-50-278Z.json` (free tier).

### Real run through the queue (India vs SL, real LLMs)
1 worker, free-tier pacing, into `data/trivia-3b.db`: 24 facts -> **22 MCQs**, 1 lifeline_only, 1 duplicate
(0.948 cosine: "overall top scorer of the match, 179" vs "top scorer for India, 179"). Took 4.5 min.
Real Gemini 503 x2 and 429 x1 happened and were retried without losing anything.

| Stage | Calls | Input tokens | Output tokens | Avg API time |
|---|---|---|---|---|
| extract (gemini-2.5-flash) | 1 | 2,431 | 1,961 | |
| write, batches of 5 (gemini-2.5-flash) | 6 | 5,623 | 3,247 | 1.7 s |
| check (Groq gpt-oss-120b) | 24 | 24,985 | 6,626 | 0.96 s |
| embed (gemini-embedding-001) | 23 | | | |

### Cost per 100 stored questions (real token counts, paid list prices)
Prices (`src/cost/prices.ts`, checked 2026-12-19), USD per 1M tokens in / out:
gemini-2.5-flash 0.30 / 2.50 (Vertex listing; thinking billed as output), gemini-embedding-001 0.15,
gpt-oss-120b on Groq 0.15 / 0.60 (aggregators; one unverified report says 0.33 / 0.71, shown as a sensitivity column).
USD -> INR 96.47 (20 Jul 2026, latest dated rate found).

| Pipeline | LLM calls | Input tokens | Output tokens | ₹ / 100 questions | ₹ if Groq costs 0.33 / 0.71 |
|---|---|---|---|---|---|
| A. Original: 1 fact per write call, Gemini checker | 226 | 195,552 | 31,070 | **13.13** | 13.13 |
| B. Batched writer (5 facts), Groq checker | 245* | 152,223 | 53,791 | **10.19** | 12.48 |
| C. B + extraction with line numbers | 245* | 153,023 | 48,250 | **8.87** | 11.16 |

\* B and C embed each question separately (the queue stores one question per job), so there are more embedding
calls; LLM calls excluding embeddings fall from 222 to 141 per 100 questions.

- Where the money goes in B: write ₹4.30, check ₹3.39, extract ₹2.47, embed ₹0.03. Batching the writer cut
  write calls per 100 questions from 113 to 27 (A's write cost was ₹5.72).
- A was re-run today (`data/cost-original.db`, `WRITE_BATCH_SIZE=1`, India): 25 facts -> 23 accepted. Its checker
  now includes the trusted match context (~350 more input tokens per check than the true original).
- C is B with the extraction stage taken from a separate line-refs run (3 matches), scaled per call.
- Caveat: every gemini-2.5-flash call today reported 0 thinking tokens; earlier phases logged ~316 per write call.
  If thinking comes back, A and B both cost more (it is billed as output).
Files: `metrics/cost-2026-12-19T08-07-11-434Z.json`, `metrics/generate-r20261219-080120.json`.

### Optimisation tested: line numbers instead of quoted snippets (extraction)
`EXTRACT_LINE_REFS=1`: the scorecard is sent with numbered lines; the model returns line numbers and code looks
up the text. Run once per variant on the same 3 matches (gemini-2.5-flash, real):

| Variant | Input | Output | API time / call | Facts kept | Facts with a number or name missing from their lines |
|---|---|---|---|---|---|
| Quoted snippets | 7,208 | 5,369 | ~4.3 s | 68 (25 / 25 / 18) | 2 (one misspelled name, one "3+") |
| Line numbers | 7,720 (+7%) | 2,591 (**-52%**) | ~2.3 s | 60 (21 / 19 / 20) | 1 ("3+") |

- Output tokens halve because the model no longer copies the scorecard text back. Snippets can't be misquoted
  any more, which removes the "snippet not found" reject class by construction.
- Cost: fewer facts (60 vs 68) per call, single run each, so the difference could be noise.
- First try failed the schema on one match (the model wrote `[[2]]`); nested lists are now flattened.
- **Left off by default.** The golden eval tests only the checker, so it can't judge an extraction change;
  this needs a review of the facts it produces (or an extraction golden set) before switching.

### Golden eval
No checker or writer prompt changed in Phase 4 (the writer batch size is an env setting; line refs are an off-by-default
extraction flag). The checker currently in use is unchanged: **18/19 caught, 0/51 false rejections** (gpt-oss-120b, Phase 3b).
Tested as a cheaper checker: **gpt-oss-20b: 17/19 caught, 0/51 false rejections** (missed real-6, which needs
a tie-break, and real-q-3). Half the price, but one more planted error gets through, so **not adopted**.
File: `metrics/eval-2026-12-19T07-41-16-029Z.json`.

### How to run
```
npm run redis:up                     # trivia-redis on port 6380
npm run worker                       # one or more, in separate terminals
npm run queue -- add <matchId>       # also: status, wait
npm run test:crash                   # kill/restart proof (mock LLM)
npm run bench:queue -- 1 5 10 --copies 5   # add --free for free-tier limits
npm run cost -- "A=data/cost-original.db" "B=data/trivia-3b.db"
```


## Phase 3b: free-tier setup (batching, Groq checker, libSQL/Turso, Render) (2026-12-19, in progress)

Constraint: free tiers only.
- The first attempt, with a batched checker, made the golden eval worse, so I stopped as the brief requires.
- The fix: the checker went back to 1 question per call, with trusted match context. That passes the gate (18/19, 0/51).
- Matches are processed over several days on Groq's free quota.

### Golden eval: batched Groq checker vs the old setup (STOP condition hit)

| setup | errors caught | false rejections | LLM calls | in | out | time |
|---|---:|---:|---:|---:|---:|---:|
| before: gemini-2.5-flash, 1 question per call | 18/19 | **0/51** | 68 | 50,381 | 6,628 | 280 s |
| after: groq openai/gpt-oss-120b, 5 per call | 18/19 | **3/51** | 14 | 23,610 | 15,829 | 298 s |

Files: `metrics/eval-2026-12-19T03-17-51-553Z.json` (before), `metrics/eval-2026-12-19T04-36-24-344Z.json` (after).

What went wrong (from the checker's own reasoning):
1. **Batching leaks evidence between items.** `planted-8` (planted error: its evidence holds only
   Mumbai's batters, so "top scorer of the match" cannot be proven) was passed. The checker cited
   J&K scores 37, 61, 27 and 34, which exist only in `planted-5`, the item before it in the same
   batch. The prompt says "judge each item only from its own evidence"; the model did not follow it.
   This is a structural risk of batching the checker, not a one-off.
2. **All 3 false rejections are "false premise" on things outside the evidence lines.**
   - `good-llm-f1` and `good-llm-f2`: the question names the tournament, venue and date. The answers
     were judged correct, but premiseTrue was false.
   - `good-code-27`: the question says "which Jammu and Kashmir bowler". The evidence is a
     "BAT Mumbai" line, so the bowler's team must be inferred and is not stated.
   - gpt-oss reads "everything the question states must be true per the evidence" more literally
     than Gemini did.
3. The old setup's one miss (`real-q-3`) is now caught. The new setup's miss is `planted-8` (point 1).
4. Output tokens went up 2.4x: gpt-oss writes longer reasoning. Calls went down 4.9x (68 -> 14).

Groq free-tier limits measured from response headers (openai/gpt-oss-120b): 100 requests/day,
8,000 tokens/min. An unbatched eval is 66 checker calls, so one eval plus three matches does not fit
into one day on one Groq model without batching.

### Golden eval on the final setup: Groq checker, 1 per call, trusted context (gate passed)

| setup | errors caught | false rejections | LLM calls | in | out | time |
|---|---:|---:|---:|---:|---:|---:|
| before: gemini-2.5-flash, 1 per call | 18/19 | 0/51 | 68 | 50,381 | 6,628 | 280 s |
| groq gpt-oss-120b, 5 per call (rejected) | 18/19 | 3/51 | 14 | 23,610 | 15,829 | 298 s |
| **now: groq gpt-oss-120b, 1 per call + trusted context** | **18/19** | **0/51** | 68 | 76,144 | 27,225 | 834 s |

File: `metrics/eval-2026-12-19T06-01-51-859Z.json`.
- `planted-8` (the evidence leak) is caught again: with one question per call there is nothing to leak.
- All 3 earlier false rejections now pass. The tournament, venue and bowler's team are confirmed from
  the trusted context.
- The one miss is `real-q-3`, the same item the old Gemini checker missed. The question asks "top
  scorer of J&K and Mumbai and the match", which is a false premise because no single player is all
  three. The checker answered "top scorer of the match" (correct, Raghuvanshi 112) and did not flag the
  confused wording. It is a known weak spot; I did not add a rule for this item.
- Cost: input tokens are about 1.5x the old setup, because each call now carries the context (about
  +350 tokens). gpt-oss writes about 4x the output tokens of gemini-2.5-flash. Time is 834 s because of
  Groq's 8,000 tokens/min pacing.

### Decision: writing is batched, verification is not
Checker batching leaked evidence across questions: `planted-8` passed because the checker used
numbers from another item in the same call (see point 1 above). A checker that can see other
questions' evidence is not an independent check, whatever the prompt says. So:
- **Writer:** Gemini 2.5-flash, 5 facts per call (batched). A leak here is harmless, because every
  question it writes is checked afterwards.
- **Checker:** Groq `openai/gpt-oss-120b`, **1 question per call** (isolated). It is a different
  model family from the writer.
- **Trusted context for the checker:** the match header (teams, tournament, venue, date) and the
  per-team "batted / bowled" player lists. Both come from the scorecard in code, not from the writer.
  The prompt says this context may confirm only those details; every stat must still come from the
  evidence lines, and the player lists hold no numbers. This is a general fix for "the question names
  the tournament, but the evidence doesn't". It was not tuned to any golden item, and the golden set
  was not changed.
- Cost: about 66 Groq calls per eval and about 1 per question in a match. With 100 requests/day on the
  free tier, the 3 matches are spread over several days.

### Deploy seed (Render + Turso)
- `data/seed/items.json` now holds **India vs Sri Lanka only**: 29 items (18 MCQ, 1 Pair It,
  10 Lifeline), all written and checked by gemini-2.5-flash.
  - Built with `SEED_MATCHES=09dba477-11e4-436f-888a-f50d835de2be npm run build:items -- 09dba477-11e4-436f-888a-f50d835de2be`.
  - 0 LLM calls: all ratings were reused.
  - First export: 31 items, byte-identical to that match's items in the previous seed. Then the 2
    team Lifelines (India, Sri Lanka) were dropped (see "Demo UX fixes"), which leaves 29.
  - Difficulty: 0.0-0.2: 12, 0.2-0.4: 12, 0.4-0.6: 5. Nothing is above 0.59, so no card is "Hard" yet.
- SA W vs India W items (made with gemini-3-flash-preview) are left out of the seed until that match
  is reprocessed on the new setup. They are still in the local bank, but not exported.
- `SEED_MATCHES` (comma list) limits only the export; the bank keeps everything.
- Dry run of `npm run seed` into a scratch local file: 29 items. Turso was not touched.

### Demo UX fixes (after playing the live demo)
1. **Lifeline is a letter game.**
   - The name is hidden as tiles. There is an on-screen keyboard (a physical keyboard works too),
     5 hearts, and the clue sits above the tiles.
   - The name never reaches the page before the game ends:
     - the feed sends only a pattern (`_____ ______`) and `lives`;
     - `POST /lifeline/letter` returns where one letter appears;
     - `POST /answers` gets the whole guess sequence, and the server replays it (`src/server/lifeline.ts`) to grade.
   - Answers are players only. Team answers were dropped, because a match has only 2 teams, so it is
     a coin toss. This removed 2 Lifelines.
   - Known limit: someone could call `/lifeline/letter` for all 26 letters to learn the name. That is
     fine for a demo. A real game would need server-side game state per session.
2. **Feed spacing.** Two items from the same fact are never within 5 cards of each other (`FACT_GAP`
   in `pickFeed`). It is greedy: take the next preferred item that shares no fact with the last 5
   cards. If nothing fits, the feed ends early rather than repeat a fact. Measured on the 29-item
   seed at all 4 levels: 29/29 items served, closest same-fact repeat 6 cards apart.
3. **Pair It result in place.** Each pair becomes a green or red row. A wrong pair shows the picked
   stat struck through, with the correct stat under it. The repeated answer list and the verdict text
   are gone.
4. **Difficulty badge.** It shows Easy (< 0.35), Medium (< 0.65) or Hard. These bands sit between the
   level tabs (0.2 / 0.5 / 0.8). The tooltip keeps the number and its parts.
5. **Counter showed 30 of 31.** The page asked for `limit=30` (`fetchFeed`'s default), so the feed
   cut off at 30. Fixed: the page asks for 50, the API maximum.

Tested in headless Chrome at 390x844 (`drive2.mjs`, scratch DB): 21/21 checks passed.
- Counter 1/29, and the page requested `limit=50`.
- Badges are words; tooltips have the number.
- No horizontal overflow on any card.
- Spacing in the order the page actually showed the cards.
- Pair It: 2 right and 2 wrong rows, the correct stat under each wrong row, no verdict box.
- Lifeline:
  - the tiles match the name's shape and start empty, and the name is not in the page;
  - a wrong letter costs a heart;
  - solving it, losing (5 wrong) and giving up each end the game;
  - the physical keyboard works.
- No console errors or warnings.

### Playtest setup
1. **First visit asks one question:** "Did you watch India vs Sri Lanka, 2nd ODI?" (Yes / Highlights
   only / No).
   - It is saved with an anonymous player id: a random UUID in localStorage. It is the same id the
     demo already sent as `sessionId`, so earlier testers keep theirs.
   - The answer goes to a new `players` table via `POST /players`. Every answer carries the player id
     in `answers.session_id`.
   - The page remembers the choice only after the server has saved it. If saving fails, the next
     visit asks again.
2. **Private stats page:** `/stats?key=<STATS_KEY>`. It is HTML rendered on the server.
   - Without `STATS_KEY` set, or with a wrong key, the page returns 404. The key is compared in
     constant time.
   - Headers: `no-store`, `noindex`, and `no-referrer`, so the key in the URL is never passed on.
   - It shows:
     - players: those who answered the first screen, and those who answered an item;
     - correct % overall, by watched group, by format, and by difficulty label (real vs predicted);
     - predicted vs real, measured per item, counting only items with 3+ answers: share in the same
       Easy/Medium/Hard band, mean |predicted − real|, and Pearson r (3+ items).
   - "Real difficulty" = 1 − the item's correct rate, the same scale as the prediction.
   - The bands are defined once, in `src/difficultyBand.ts`. The feed now sends `difficultyLabel`
     from the server, so the badge and the stats cannot disagree.
3. **Redeploys never delete answers:**
   - The seed upserts and deletes rows only in `items`. Nothing in the code deletes or rewrites
     `answers`.
   - Schema changes only add (`CREATE ... IF NOT EXISTS`, `ADD COLUMN` when missing). They run on
     every start, so the live Turso table (9 answers in the old shape) is migrated in place.
   - Each answer now stores its item's format and predicted difficulty when it is made. Removing or
     re-rating an item in a later seed does not change past stats. Old answers are backfilled from
     `items` while the item still exists.
   - On Render (`RENDER` is set) the server and the seed refuse to run unless `DB_TARGET=turso`. A
     missing env var can no longer send answers to the container's throwaway disk.

Tested on a copy of a database in the old answers shape (5 answers):
- the migration added both columns and backfilled 5/5;
- redeploy 1 seeded without the 4 answered items (29 → 25 items): still 5 answers, same ids, format
  and difficulty kept;
- redeploy 2 used the full seed: still 5 answers;
- with `RENDER=true` and `DB_TARGET=local`, the server and the seed both exit with the error and
  create no file.

Browser at 390x844 (`drive3.mjs`): 27/27 checks.
- First visit: the question shows, with no feed, tabs or footer behind it.
- After choosing, the feed starts. A reload does not ask again and keeps the same id. A new player
  is asked.
- Players are stored with watched = highlights / no. All 5 answers carry the player id, format and
  difficulty.
- `/stats`: 404 with no key or a wrong key; 200 with the key.
- All sections render. No horizontal overflow: the item table was reworked after the first screenshot
  cut off its right-hand columns.
- No console errors.

### Calls and tokens per match: baseline (unbatched, before)
- J&K vs Mumbai (`metrics/generate-r20261219-031936.json`, complete run, 19 facts):
  - 39 LLM calls (1 extract + 19 write + 19 check), in=24,817, out=4,856;
  - 19 embedding calls.
- Per question, unbatched: write about 690 in / 110 out, check about 650 in / 65 out, one call each.
  Measured over 24 writes and 22 checks of the India vs Sri Lanka run.
- After (batched): not measured yet. The writer is on Gemini, which is out of free quota until
  08:00 UTC, and the run is on hold because of the eval.

### Built and tested so far
- Batched writer (5 facts per call). The checker was batched too, then put back to 1 per call (see
  the decision above). The accept rule (`decide`) is unchanged. The pipeline runs in rounds: round 2 is the one retry. There is one embedding call per
  round instead of one per question.
- Groq provider: `LLM_CHECKER_PROVIDER=groq`, `GROQ_API_KEY`. Calls are paced per provider; Groq is
  paced by tokens used (`GROQ_TPM`). The retry parser handles Groq's "try again in 14m24s" format,
  plus retry-after headers.
- libSQL (`@libsql/client`) replaces better-sqlite3, with the same schema.
  - `DB_TARGET=local` (default, file) or `turso` (explicit only).
  - The server no longer seeds. `npm run seed` syncs items to the selected database.
  - Tested: the old bank reads back identically (44 items, 0 LLM calls on rebuild, embeddings intact,
    3072 dims). Seed is idempotent. Answers survive a server restart.
  - Turso was checked with one read-only `SELECT 1`: reachable, about 0.7 s, region
    aws-ap-southeast-1, no tables. Nothing was written to it.


## Phase 3: Score and serve (2026-12-19)

Goal: a live demo link for dubdub. Mixed feed (MCQ + Pair It + Lifeline), each item with an
explainable difficulty, answers logged and kept across restarts.

**Status:** everything is built and runs locally and in Docker. Two parts are still open:
- **Deploy.** It waits for `railway login`, which needs a browser.
- **Data.** 2 of the 3 planned matches are in the bank, and both are incomplete. The cause is the
  Gemini free-tier quota (see "Quota" below).

### How to run
```
npm run generate -- <matchId>      # facts -> MCQs (checks 1-3 + option check), as before
npm run build:items                # MCQ/Pair It/Lifeline items + difficulty -> data/seed/items.json + metrics/items-*.json
npm run build && npm start         # API + demo page on :8787 (DB_PATH, SEED_PATH, PORT)
npm run dev:web                    # Vite dev server, proxies the API to :8787
```

### What was built
1. **Option check** (`checks/options.ts`, code). The writer now states its `answerRole`, and every
   option must fit that role:
   - bowler: the option must have bowled in this match;
   - batter: the option must have batted;
   - fielder: any player in the match.

   Failures are rejected as `bad_options`. Questions with only two possible answers (toss, winner,
   bat/bowl) skip the MCQ and become Lifeline-only facts (`facts.outcome = lifeline_only`).
2. **Difficulty** (`pipeline/difficulty.ts`). One LLM call per item rates `fame` (1-5, for a casual
   Indian fan) and `questionType`. Code adds match prominence and combines them:
   `score = 0.5*(5-fame)/4 + 0.3*type + 0.2*(1-prominence)`.
   - type: result_level 0, specific_stat 0.5, dismissal_detail 1.
   - prominence: IPL or full-member men's international 1, women's international 0.7, franchise 0.6,
     associate 0.4, domestic or youth 0.3. Prominence is decided by rules on the match name, not by the LLM.
   - Every part is stored (`items.difficulty_json`), and the badge tooltip shows them.
   - The old memory panel was dropped: no model can know a match from this week.
3. **Pair It** (`pipeline/buildItems.ts`, code only, no LLM).
   - Pairs come from the BAT/BOWL line that is the evidence of a verified fact. Only notable stats
     are used: 20+ runs, or 1+ wickets.
   - Checks: 4 different players, 4 different stat values, every pair carries its factId.
4. **Lifeline** (code).
   - The answer is the first player named in a verified fact, or the team if no player is named.
   - The clue is the fact with the name replaced by "this player"/"this team".
   - Only notable facts are used (ranking, result, toss, total, 30+ runs or 2+ wickets).
   - Leak check: no part of the answer's name may remain in the clue.
5. **API** (`server/app.ts`, Hono).
   - `GET /feed?difficulty=&limit=` returns items closest to the target difficulty, interleaved by
     format. Answers are never in the feed.
   - `POST /answers` is graded on the server and logs item, session, choice, correct and time. It
     returns the answer and an explanation.
   - Also `/stats` and `/health`.
6. **Demo page** (`web/`, Vite + React).
   - Dark, one card per screen, swipe left / arrow key / Next.
   - Difficulty chips (Mixed, Easy, Medium, Hard) and a corner badge with the score.
   - No photos and no copied layouts.
7. **Server** (`server/main.ts`) serves the API and the built page from one process. On start the
   items table is made equal to `data/seed/items.json`. Answers are never touched.

### Decisions and why
- **Lifeline asks the player to commit first** ("No idea" or "I've got it"), then the server reveals
  the answer. The feed has no answers, so a "reveal" button alone had nothing to show. It also makes
  the self-report an answer we can log.
- **Notable-only feed.** The bank keeps every verified question, but the feed skips trivia nobody
  could know, such as "who was not out on 0 off 0 balls". This removed 3 MCQs and 3 Lifelines.
  Same rule for all three formats.
- **Stale items are deleted.** Before this, a rebuild only upserted, so an item that was filtered out
  stayed in the bank and in the seed. Now `build:items` replaces each match's item set, and the
  server makes its items equal to the seed.
- **Deploy target: Railway** (one Docker service with a volume at `/data`, `DB_PATH=/data/trivia.db`).
  - It is the simplest free option where answers survive restarts. SQLite stays as is, and it is one
    service for the API and the page.
  - Render's free tier has no persistent disk, so answers would be lost on every restart.
  - Cloudflare Workers + D1 would mean rewriting the DB layer.
  - Cost: Railway's free plan has about $1/month of credit after the trial. That is enough for one
    small idle service.
- **Separate, smaller model for difficulty** (`LLM_DIFFICULTY_MODEL`, used here: `gemini-3.1-flash-lite`).
  The rating is low-stakes: it never rejects anything and only orders the feed. Writer and checker were
  NOT moved to a lighter model, because that would change what "verified" means without an eval.

### Quota (the main blocker this phase)
The Gemini free tier allows **20 requests per day per model**:
`generate_content_free_tier_requests, limit: 20`. One match needs about 75 calls (1 extraction, then
about 3 per fact). So a full match does not fit into one model's daily free quota.
- Match 1 ran on `gemini-2.5-flash` until a 429 asked us to wait 15,620 s. That run was killed by hand.
- Match 2 ran on `gemini-3-flash-preview` until it hit its own limit at fact 11.
- The client used to sleep for as long as the provider asked. It now **fails fast if the provider asks
  for more than 120 s** (`MAX_WAIT_MS`), instead of hanging for 4 hours.
- Fix options:
  1. A paid Gemini key. At list prices the whole run costs well under $1.
  2. A Groq key for some stages (CLAUDE.md already plans Groq).
  3. Wait and run about 20 calls a day.

### Measured
Bank snapshot: `metrics/items-20261219-040410.json`. The partial generate runs wrote no metrics of
their own, so these numbers come from the DB.

| match | model (writer + checker) | facts processed | MCQ stored | Lifeline-only | rejected |
|---|---|---:|---:|---:|---|
| India vs Sri Lanka, 2nd ODI (men's intl) | gemini-2.5-flash | 23 (run cut short) | 21 | 1 | 1 `bad_options` (after 1 retry) |
| SA Women vs India Women, 1st ODI | gemini-3-flash-preview | 10 (quota at fact 11) | 8 | 2 | 0 |
| J&K vs Mumbai (domestic) | - | not run (quota) | - | - | - |

- **Option check:** 2 of 34 writer attempts failed it, both on the same fact. The writer offered
  "Charith Asalanka", who did not bat, as a wrong option for "top scorer for Sri Lanka". The retry
  made the same mistake, so the fact was rejected. Without this check, that option was a free
  elimination for any fan who knew the XI.
- **Correctness check:** passed all 32 questions that reached it (29 MCQs and 3 two-way questions,
  which became Lifeline-only). I checked the 29 MCQs by hand, match 1 against the raw scorecard rows
  and match 2 against its RANK/BAT lines, and found no wrong answer key.
- **Items** (after the notable filter): **44 = 26 MCQ, 1 Pair It, 17 Lifeline.**
  - Pair It: only 1 set, because 2 short matches give 5 notable verified BAT/BOWL lines. The rest are
    left over: you need 4 to make a set.
- **Difficulty spread:** 0.00-0.20: 21, 0.20-0.40: 15, 0.40-0.60: 8, 0.60-1.00: **0**. Min 0.00, max
  0.59, mean 0.22.
  - It is easy-heavy because both matches are high-prominence (the prominence term adds 0 for India vs
    Sri Lanka) and most players are famous (fame 4-5 on 36 of 44 items).
  - The domestic match would add the hard end (+0.14 from prominence alone).
  - The "Hard" chip currently returns the hardest items that exist (about 0.5).
- **Difficulty cost:** 45 calls, in=15,515, out=2,357 tokens (flash-lite). A rebuild with no changes
  makes **0 calls**: an item's rating is reused when its text has not changed.
- **API tests** (local and in Docker):
  - every format graded right and wrong; Pair It returns per-pair results;
  - a wrong choice type gives 400, an unknown item 404, a bad body 400 with field errors;
  - the feed JSON contains no answer fields;
  - answers survived a server restart, and a **new container on the same Docker volume**.
- **Page:** checked at 390 px (phone) by driving headless Chrome: MCQ, Pair It (2 pairs swapped on
  purpose, shown as wrong) and Lifeline (reveal after commit).

### Items I think are wrong or weak
- The rater labelled "Who remained not out with 0 runs?" as `result_level`. It is now out of the feed
  (notable filter), but it shows the rater is noisy. One call per item, with no second opinion.
- Rater reasons call the match "hypothetical" or "future", because the model's knowledge ends before
  2026. This has no effect on the score.
- Match 2's facts were extracted by `gemini-3-flash-preview`. Their statements copy the RANK line
  format, so its Lifeline clues read terse: "Top scorer of the match: this player (India Women), 110
  runs". They are correct.
- Bare-stat Lifelines ("This player scored 52 off 50 balls.") depend on the match name shown on the
  card for context.

### Files (new or changed in Phase 3)
- `src/pipeline/checks/options.ts`: role-based option check, two-way detection.
- `src/pipeline/difficulty.ts`: rating prompt, prominence tiers, weighted formula.
- `src/pipeline/buildItems.ts`: MCQ, Pair It and Lifeline items from verified facts, with their checks.
- `src/cli/buildItems.ts`: builds every match, reuses unchanged ratings, writes the seed and metrics.
- `src/server/app.ts`: feed, answers (graded on the server), stats.
- `src/server/main.ts`: seed sync, static page, port.
- `src/db.ts`: tables `facts`, `items`, `answers` and their queries.
- `src/ingest/scorecard.ts`: `inningsSides` (handles mangled innings labels such as
  "South Africa Women,India Women Inning 1"), `roster`.
- `web/`: the demo page.
- `Dockerfile`, `.dockerignore`, `railway.json`: deploy.
- `src/llm/client.ts`: fail-fast on long provider waits; `difficultyModel()`.


## Phase 2, part 2: structured checker + code-computed rankings (2026-12-19)

**Result:** on a fresh bank, 19/19 stored questions are correct (checked by hand), compared with 17/19 before.
Eval: 18/19 errors caught, 0/51 false rejections. One match and one run, so this is strong evidence, not proof.

### Step 1: structured checker (v3)

The checker no longer gives a verdict. It returns `{ reasoning, premiseTrue, correctOptions: [...] }` and **code**
accepts only if `premiseTrue && correctOptions == [ourIndex]`. Otherwise:
false premise -> `ambiguous`, no option or 2+ options -> `ambiguous`, one different option -> `wrong_answer`.
Why: with a single verdict, the checker wrote the right working ("Sunil Kumar is not in the options") and then
picked "the best of the four". real-q-2 and real-q-3 (the two wrong questions that were stored) were added to
`eval/golden.json`, which now has 70 items: 51 good, 19 errors.

| checker | items | errors caught | planted | real | false rejections | calls | in / out tokens |
|---|---:|---:|---:|---:|---:|---:|---:|
| v2 single verdict (before) | 68 | 16/17 | 11/11 | 5/6 | 0/51 | 66 | 41,678 / 5,450 |
| v2 on the 2 new items only | 2 | 2/2 | | 2/2 | | 2 | |
| **v3 structured (after)** | 70 | **18/19** | 11/11 | 7/8 | **0/51** | 68 | 50,381 / 6,628 |

v3 missed real-q-3 ("top scorer of J&K **and** Mumbai and the match"): it read the question as "phrased loosely"
and marked the premise true.

**Run-to-run variance matters more than the version.** At temperature 0, v2 rejected real-q-2 and real-q-3 in the
eval but passed both in the live run. Repeating the 8 real-error items 3 times with each version: v2 24/24,
v3 24/24. The misses are intermittent (roughly 1 in 20-30 checks on hard items), and v2 vs v3 differ within that
noise. v3 is kept because the accept rule is now code you can read and test, not because it measured better.
A single eval run should be read as ±1-2 items.

### Step 2: rankings computed in code

`src/ingest/rankings.ts` computes these from the parsed scorecard and adds them to the scorecard text as `RANK` lines:
top scorer per team and for the match; best bowling figures per team and for the match (most wickets, then fewest
runs); best and worst economy (min 3 overs); highest and lowest strike rate (min 10 balls); most sixes. Economy and
strike rate are compared exactly from runs and balls (cross-multiplied), not from the API's rounded figures. Equal
deciding numbers produce `TIE between A and B`. Checked on this match (J&K best figures = Sunil Kumar 1/31) and on
a hand-made tie case (equal top scorers, 2/21 beating 2/30, 3.3 overs counting as at least 3 overs).

Extraction rules changed: every ranking fact must quote exactly one `RANK` line, and no other comparisons are
allowed. **Code enforces it:** a fact using ranking words (top scorer, best, worst, most, highest, lowest, only,
shared, tie…) without a `RANK` snippet is rejected as `ranking_without_rank_line` and counted. It fired 0 times in
this run. The checker treats `RANK` lines as ground truth.

| generate, fresh bank, same match | facts | accepted | rejected | wrong questions stored (hand audit) | LLM calls | in / out | extraction in / out |
|---|---:|---:|---:|---:|---:|---:|---:|
| before: v2 checker, LLM ranks (r…024447) | 17 | 17 | 0 | **2/17** (J&K best figures, "top scorer of both teams") | 35 | 26,811 / 8,970 | 1,935 / 4,933 |
| **after: v3 checker + RANK lines (r…031936)** | 19 | 19 | 0 | **0/19** | 39 | 24,817 / 4,856 | 2,208 / 1,497 |

What changed, and what did not:
- The improvement comes from **removing the error at its source**, not from the checker catching more. The checker
  rejected nothing in either run. The ranking errors simply were not generated.
- Extraction output dropped 70% (4,933 -> 1,497) because a ranking fact now quotes 1 line instead of up to 16.
  **This changes the Phase 4 baseline:** the line-number optimisation should be measured against the new extraction
  (in=2,208, out=1,497), not the v1 numbers below.
- Correctness of ranking questions now depends on `rankings.ts`, which is plain code and can be unit tested.
  The only tests so far are the two manual checks above.
- Still weak: wrong options. The toss question offered "Delhi" and "Karnataka", and the J&K best-figures question
  offered a player who did not bowl. They are correct but easy. Nothing checks option quality yet.
- The old bank was kept as `data/trivia-before-rankings.db` (gitignored). The duplicate threshold was left at 0.92.

## Phase 2: Verify (2026-12-19)

**Goal:** no wrong or ambiguous question gets through, proven with numbers.
**Status:** all three checks, SQLite storage, one retry, and an eval are built and measured.
At the end of part 1 the goal was not met: the eval caught 16/17 errors with 0 false rejections, but a live run
stored 2 wrong questions out of 19. **Part 2 (above) addresses this.**

### How to run

```
npm run eval                         # checks 1-2 on eval/golden.json (~66 LLM calls, ~5 min on the free tier)
npm run eval -- <id> <id>            # only some items (quick experiments; saved as metrics/eval-subset-*)
npm run generate -- <matchId>        # facts -> write -> check 1-3 -> store or reject (one retry)
```
New env vars (all optional): `LLM_CHECKER_MODEL` (defaults to `LLM_MODEL`), `EMBEDDING_MODEL`
(default `gemini-embedding-001`), `LLM_MIN_INTERVAL_MS` (default 4000 = 15 calls/min), `DB_PATH` (default `data/trivia.db`).

### Pipeline per fact

```
write question (LLM, temp 0.7)  -> also returns coreQuestion (the question without match context)
check 1 format       (code)      4 options, all different (case/space-insensitive), answerIndex 0-3
check 2 correctness  (LLM, temp 0, LLM_CHECKER_MODEL)   sees evidence lines + question + options,
                                 NOT our answer and NOT the fact statement; must pick our index
check 3 duplicate    (embeddings) coreQuestion + answer vs stored questions of the same match, cosine >= 0.92
store in `questions`, or log the attempt in `rejected` (reason + checker explanation) and retry once.
Duplicates are not retried: the same fact would give the same question again.
```

### Files

| File | What it does |
|---|---|
| `src/pipeline/checks/format.ts` | Check 1. Takes `unknown` fields, so the eval can feed it broken items the schema would never let through. |
| `src/pipeline/checks/correctness.ts` | Check 2. The reply schema puts `reason` first, so the model writes its working before it commits to an answer. |
| `src/pipeline/checks/duplicate.ts` | Check 3: cosine similarity, the threshold, and what text gets embedded. |
| `src/pipeline/processFact.ts` | One fact: write, run checks 1-3, store or reject, one retry. |
| `src/db.ts` | SQLite (better-sqlite3): `questions` and `rejected` tables, plain portable SQL. Embeddings are Float32 BLOBs. |
| `src/runId.ts` | Run id. Fact and question ids now include it, because the LLM numbers facts differently on every run. |
| `src/cli/eval.ts` | `npm run eval`: report plus `metrics/eval-*.json`. |
| `eval/golden.json` | 68 items: 51 good, 17 errors. Frozen; how it was built is described inside the file. |

### Decisions and why

1. **The checker never sees our answer or the fact.** If it saw our answer it could simply agree. If it saw the
   fact it would inherit the fact's mistakes: the real errors are false facts with real evidence lines.
2. **An API failure is never a verdict.** The first eval run counted 20 quota errors (HTTP 429) as "ambiguous". That
   made 17 false rejections and 3 fake catches out of nothing. Now the client throws `LlmApiError` (API failed) or
   `LlmReplyError` (the model replied with something unusable). `generate` stops on an API error. `eval` reports
   API errors separately and leaves them out of every rate. A reply the checker cannot parse still rejects the
   question, because unverified means not accepted.
3. **Rate limits are handled.** The Gemini free tier allows 15 requests/min and asks for a ~55 s wait on a 429.
   The SDK's own retries give up after a few seconds, so they are off. The client spaces calls 4 s apart and,
   on a 429 or 5xx, waits as long as the provider asks (up to 4 tries). In these runs, 503s happened and were retried.
4. **Duplicate check: what we embed matters more than the threshold.** See "Duplicate threshold" below.
   The writer returns a `coreQuestion` without match context, and only questions of the same match are compared.
5. **IDs now include a run id** (`<matchId>-<runId>-f<n>-q<attempt>`): "f3" means a different fact on every run.
6. **The golden set is built from three kinds of items:** 16 LLM questions checked by hand (Phase 1), 35 questions
   built by code from single scorecard rows (correct by construction), and 17 errors. The errors are 11 planted
   (wrong key, two correct options, evidence that cannot settle it, false premise, duplicate options, bad index)
   and 6 real model errors.
7. **No test leakage.** One prompt draft used the golden set's own figures ("1/31 is better than 1/35") as its
   example. It was swapped for general numbers (2/40 vs 2/44) before the reported run, and that subset result was discarded.

### Measured: eval (checks 1-2 on eval/golden.json, gemini-2.5-flash)

| checker prompt | errors caught | planted | real | false rejections | API errors | calls | in / out tokens |
|---|---:|---:|---:|---:|---:|---:|---:|
| v1 | 14/17 | 11/11 | 3/6 | 0/51 | 0 | 66 | 34,550 / 3,889 |
| v2: write the full ranking with tie-break numbers first | **16/17** | 11/11 | 5/6 | **0/51** | 0 | 66 | 41,678 / 5,450 |

Missed with v2: `real-2` ("three bowlers shared the best figures"). The checker writes the correct ranking
(1/31 < 1/35 < 1/55) and then accepts "shared" anyway. Each number comes from one run; temperature 0 is not
fully deterministic on Gemini, so ±1 between runs is plausible. 2 of 68 items (the format errors) are caught
by code with no LLM call.

### Measured: generate (match c01bee15, J&K vs Mumbai)

| run | bank before | facts | accepted (1st try) | rejected | by reason | LLM calls | in / out | time |
|---|---:|---:|---:|---:|---|---:|---:|---:|
| r…024447 (run 1) | 0 | 17 | 17 (17) | 0 | none | 35 | 26,811 / 8,970 | 142 s |
| r…024709 (run 2, same match) | 17 | 17 | 2 (2) | 15 | duplicate 15 | 35 | 27,128 / 8,757 | 142 s |

Each run also made 17 embedding calls. The time is mostly the 4 s pacing between calls.
An earlier run (r…023926, metrics kept) used the first duplicate set-up (question+answer with match context, 0.9).
It flagged 6 duplicates, and **all 6 were false**: "most sixes?" vs "Mumbai top scorer?" scored 0.93
because both answers are Raghuvanshi. That database was reset.

**Hand audit of everything stored (19 questions): 17 correct, 2 wrong. Both passed the checker.**
- f6: "Which J&K bowler recorded the best bowling figures?" is keyed to Auqib Nabi (1/35). The best was
  Sunil Kumar (1/31), who is not an option. The checker wrote "Sunil Kumar is not in the options… Auqib Nabi
  has the best among the options" and passed it.
- f3: "Who was the top scorer of Jammu and Kashmir and Mumbai and the match?" has a false premise. The checker wrote
  "Shubham Khajuria is the top scorer of Jammu and Kashmir" and then passed Raghuvanshi.
Both are in `eval/golden-real-errors.json` (real-q-2, real-q-3), but not yet in `eval/golden.json`.

So the eval's 16/17 overstates live safety: the pass rate in run 1 was 100%, and 2 of those 17 were wrong.

### Duplicate threshold

Calibration data: the Phase 1 run (17 questions) and run r…023926 (18 questions) asked about mostly the same
facts. I labelled the cross pairs by hand: 14 duplicates (same question, different words), 579 non-duplicates
(2 borderline pairs left out). Both batches were embedded with each candidate text (`logs/dup-calibration*.json`):

| embedded text | best threshold | duplicates caught | non-duplicates wrongly flagged |
|---|---:|---:|---:|
| full question + answer | 0.96 | 11/14 | 4/579 |
| full question only | 0.96 | 10/14 | 6/579 ("highest" vs "lowest strike rate" = 0.97) |
| match context removed, question only | 0.96 | 9/14 | 0/579 |
| **match context removed, question + answer** | **0.92** | **12/14** | **0/579** |

Why: the match context ("In the Vijay Hazare Trophy … between J&K and Mumbai") is shared by every question,
so it dominates similarity: the same question with different context wording scored 0.89. Adding the answer
keeps "highest" vs "lowest" apart. The calibration removed context with a regex that only knows this match;
the pipeline instead has the writer return `coreQuestion`, which works for any match.

Live check (run 2 = the same match again, real duplicates):
- Rejected 15. 13 are clear rewordings at 0.95-1.00. One is borderline (0.922, "not out alongside Parkar" vs
  "who remained not out in the chase"). One is arguably not a duplicate (0.931, "Mumbai top scorer?" vs
  "century for Mumbai?", both Raghuvanshi).
- Kept 2: "lowest strike rate" (0.911, a real duplicate, **missed**) and "top scorer of the match" (its nearest
  question is the false-premise f3, so keeping it was fine).

### Known problems and next step

1. **The checker sees the problem and still passes the question** (f6, f3, real-2). Proposed fix: replace the single
   verdict with structured fields that code combines:
   `{ "premiseTrue": bool, "correctOptions": [indices], "reason": "..." }`, where code accepts only if
   `premiseTrue && correctOptions == [ourIndex]`. The model then has to commit to each part separately, and the
   "best among the options" escape is gone. Then add real-q-2 and real-q-3 to `eval/golden.json` and re-measure.
2. **Ranking facts are the error source in every phase so far.** Computing leaderboards (best figures, top
   scorer, best economy) in code and giving them to the extractor as lines would remove the error at its source.
3. **Weak wrong options.** The toss question offered "Bengaluru" and "Draw". The checker only checks correctness,
   not quality.
4. **Duplicate edge cases:** a few same-answer, different-question pairs land near 0.92, so the threshold needs
   re-checking on a second match.

## Phase 1: Generate (2026-12-19)

**Goal:** a real finished cricket match goes in, and multiple-choice questions come out, printed to the console.
This covers build phases 1 and 2 in CLAUDE.md: setup, schemas, cricket ingest with a disk cache, fact
extraction and question writing.

**Status:** it works end to end on one real match. No checks, storage or queue yet; those come in later phases.

### How to run

```
cp .env.example .env                 # add CRICKETDATA_API_KEY and LLM_API_KEY
npm install
npm run matches                      # recently finished matches + ids (1 hit, then cached for the day)
npm run generate -- <matchId>        # scorecard -> facts -> questions, printed with totals
```

Single steps: `npm run fetch -- <id>` (scorecard only), `npm run facts -- <id>` (extraction only),
`npm run llm:check` (one tiny LLM call to test .env), `npm run question:check` (writer on 3 hand-verified facts),
`npm run typecheck`.

### Pipeline

```
matchId
  -> getScorecard        cricketdata.org, cached to data/raw/<matchId>.json      (code)
  -> parseScorecard      Zod schema written from a real response                 (code)
  -> scorecardToText     one text line per result / toss / total / batter / bowler (code)
  -> extractFacts        up to 25 facts, each quoting its evidence lines          (1 LLM call)
       snippet check     every quoted line must exactly match a scorecard line    (code)
  -> writeQuestion       one fact -> one MCQ                                      (1 LLM call per fact)
       shuffle           code shuffles the 4 answers and sets answerIndex         (code)
  -> print + save        console, and logs/generate/<matchId>-<time>.json
```

### Files

| File | What it does |
|---|---|
| `src/env.ts` | Reads env vars and checks them with Zod. Each part asks only for what it needs, so listing matches works without an LLM key. A missing key stops the run at startup with a clear message. |
| `src/schemas.ts` | `Fact`, `Question`, `RejectReason`. Every LLM output is validated against these. |
| `src/ingest/cricket.ts` | API client with a disk cache. Prints the hit cost of every live call. |
| `src/ingest/scorecard.ts` | Zod schema for the scorecard, `scorecardToText()` and `playersByTeam()`. |
| `src/llm/client.ts` | `callJson()`: one OpenAI-compatible call in JSON mode, validated with Zod, tokens logged, failed replies saved. |
| `src/pipeline/extractFacts.ts` | Extraction prompt and the exact-line snippet check. |
| `src/pipeline/writeQuestion.ts` | Question-writing prompt, shuffle and `answerIndex`. |
| `src/cli/*.ts` | The npm scripts. Thin: they call the functions above and print. |
| `eval/golden-real-errors.json` | Real model errors found in this phase, labelled, for the checker eval. |

### Decisions and why

1. **Cache every API response on disk, and never fetch a match twice.** A real response showed that a
   scorecard costs **10 hits**, not 1 (`info.hitsUsed` = cost of this call, `info.hitsToday` = day total).
   The free plan is 100 hits a day, so about 9 new scorecards a day. The match list costs 1 hit and is cached
   once per day. Error responses come back as HTTP 200 with `status != "success"`; they are not cached,
   so a temporary error cannot get stuck on disk. The API echoes the key in every response body; it is
   removed before saving.
2. **Inspect a real response before writing the parser.** The docs did not match reality:
   - not-out and retired batters have no `dismissal`, `bowler` or `catcher`, only `dismissal-text`;
   - `extras` and `totals` are always empty objects, so innings totals come from `score[]`;
   - overs are cricket notation (8.3 = 8 overs and 3 balls), not decimals;
   - `tossWinner` is lowercase ("mumbai"), and innings are named per team ("Mumbai Inning 1").
   The Zod schema covers only the fields we use and fails loudly, naming the field, if the shape changes.
3. **Turn the scorecard into plain text lines before the LLM sees it.** Code builds lines like
   `BAT Mumbai: Angkrish Raghuvanshi 112 off 73 balls, ..., not out`. Each BAT line ends with its dismissal
   text, so we can ask who dismissed whom. Team names use the `teams[]` spelling. The LLM reads less noise
   than raw JSON, and the lines are the unit of evidence.
4. **Facts quote whole lines, and code checks them exactly.** `sourceSnippets` is a list: a comparison
   fact ("top scorer of the match") must quote every line it compares against. The check is an exact
   whole-line match, not a substring match. A substring check would accept a snippet like "112", which
   proves nothing.
5. **No arithmetic in facts.** Facts may only state numbers that appear in the quoted lines. Comparisons
   (highest, most) are allowed; sums and differences are not. This keeps every fact checkable from its quotes.
6. **IDs and answer positions are set by code, not by the LLM.** Fact IDs are `<matchId>-f<n>` and question
   IDs `<factId>-q1`, so they are stable when we later make runs idempotent. The writer returns the correct
   answer and three wrong ones as text; code shuffles them and computes `answerIndex`. LLMs tend to put the
   right answer in the same slot, and this makes the index correct by construction.
7. **Real wrong options.** The writer gets each team's player list, so wrong options are real players from
   the same match, not invented names.
8. **Temperature by job.** 0 for extraction (consistency), 0.7 for writing (variety). `temperature` is a
   required argument, so every caller chooses on purpose.
9. **One small LLM wrapper, provider from env.** Base URL, key and model come from env (Gemini's
   OpenAI-compatible endpoint), so switching provider is a config change. Replies are validated with Zod;
   a reply that is not JSON or fails the schema is saved to `logs/failed/` with the prompt. Every call logs
   input and output tokens. Retries on 429 and 5xx use the SDK's built-in backoff; a real per-provider rate
   limiter comes later.
10. **Save every run.** `npm run facts` and `npm run generate` write their full output to `logs/`.
    The first prompt comparison was hard to analyse because the output had not been saved.

### Measured

End-to-end run on match `c01bee15-ee17-456a-bf86-f90fccff1422` (J&K vs Mumbai, Vijay Hazare Trophy,
2026-12-16, Mumbai won by 7 wkts), `gemini-2.5-flash`, extraction prompt v3:

| metric | value |
|---|---|
| facts proposed / kept | 17 / 17 |
| snippet check failures | 0 |
| questions written / failed (schema) | 17 / 0 |
| LLM calls | 18 (1 extraction + 17 questions) |
| input / output tokens | 13,279 / 6,317 |
| of which extraction | 1,935 in / 4,923 out |
| per question (writer only) | ~667 in / ~82 out |
| wall time | 21.0 s, sequential |
| cricket API hits | 0 for this run (cached); 11 total to build the phase |

Correctness, checked by hand against the scorecard:

| result | count | examples |
|---|---:|---|
| question correct and fair | 15 / 17 | |
| question with the wrong answer marked | 1 / 17 | Q6: "shared best figures", marks Umran Malik (1/55); the best figures were Sunil Kumar (1/31) |
| question correct but weak | 1 / 17 | Q2 (toss): only 2 teams exist, so 2 options are player names |
| fact false but question still correct | 1 | Q3's fact says Raghuvanshi was J&K's top scorer; the question only asks about the match top scorer |

Other observations:
- **Temperature 0 is not deterministic on Gemini.** The same prompt and match gave 19 facts in one run and
  17 in the next, with different wording. Any before/after measurement needs several runs, not one.
- **Thinking tokens:** Gemini reports `total_tokens = prompt + completion` exactly, so any thinking is
  already inside `completion_tokens`. The `out` number is what gets billed.

### Known problems (carried into the next phases)

1. **The snippet check proves the evidence is real, not that the claim is right.** Every fact passed it,
   including the false ones. The correctness check (pipeline check 2) is what closes this gap.
2. **The model does not apply tie-breaks.** "Best bowling figures" ties (most wickets, then fewest runs)
   were wrong in 3 of 3 runs, even after the rule was added to the prompt. A code-side fix: compute
   leaderboards (top scorer, best figures, best economy) in code and give the model those lines to quote.
3. **Combined claims still appear** ("top scorer of Mumbai and the match"), and combined claims are where
   the false ones hide (Q3's fact).
4. **Output tokens grow with comparison facts,** because each one copies up to 16 lines. See the baselines below.
5. **Weak wrong options for two-way questions** (toss, winner).

## Baselines

### Fact extraction tokens (before line-number optimisation)
Recorded 2026-12-19, match `c01bee15-ee17-456a-bf86-f90fccff1422` (J&K vs Mumbai, Vijay Hazare Trophy),
model `gemini-2.5-flash`, temperature 0, first extraction prompt (priority list, max 25 facts):

| facts kept | LLM calls | input tokens | output tokens |
|-----------:|----------:|-------------:|--------------:|
| 11         | 1         | 1741         | 3147          |

Most of the output tokens are copies of whole scorecard lines: a comparison fact such as
"top scorer of the match" quotes all 16 BAT lines. Planned fix for Phase 4 (Scale and cost):
number the lines, have the model return line numbers, and resolve them to text in code.
Re-measure on this same cached match to get a before/after number.

### Extraction prompt versions (same cached match, gemini-2.5-flash, temperature 0, 1 call each)

| prompt | change | facts kept | snippet not found | in | out | known errors |
|---|---|---:|---:|---:|---:|---|
| v1 | priority list, max 25 | 11 | 0 | 1741 | 3147 | none found, but coverage gaps (no J&K top scorer, strike rates, expensive economy, dismissals) |
| v2 | "aim for 20-25", explicit coverage list | 17 | 0 | 1813 | 7024 | f7 false claim (Thakur "3+ wickets", took 2); f5 "shared best figures" ignores tie-break; f1, f6 combine two claims |
| v3 | v2 + one claim per fact, tie-break rule, min 3 overs / 10 balls for economy and strike-rate comparisons | 19 | 0 | 1935 | 7157 | f7-type false claim: gone. f5-type "shared best figures": **still there** (f6). New: "3-wicket haul" for a 4-wicket haul (f9). Still 3 combined facts (f4, f5, f10). Min-overs/balls rules followed. |
| v3 (rerun inside `generate`) | same prompt | 17 | 0 | 1935 | 4923 | "shared best figures" again (f6, which became a wrong question, Q6); new false claim: Raghuvanshi "top scorer of Jammu and Kashmir and Mumbai" (f3) |

What this shows:
- The snippet check passed every fact in every run, including the false ones. It proves the evidence is real,
  not that the claim is right. That gap is what the correctness check (pipeline check 2) is for.
- Prompt rules fix some errors (false wicket counts, minimum-overs filtering) but not ranking with
  tie-breaks: the model states the rule and still does not apply it. A code-side fix would be to compute
  leaderboards (best figures, top scorer) in code and give the model those lines to quote.
- All real errors are kept in `eval/golden-real-errors.json` for the checker eval
  (6 facts, 1 question; the first 2 have reconstructed snippets because that run was not saved).
- Output tokens more than doubled from v1 to v2 because more comparison facts = more copied lines.
  That is the cost the line-number optimisation (Phase 4) targets.
