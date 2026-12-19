# NOTES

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
