# NOTES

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
