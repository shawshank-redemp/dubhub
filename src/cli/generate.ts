import { mkdir, writeFile } from "node:fs/promises";
import { openDb, recordCall, storedForDuplicateCheck } from "../db.js";
import { getScorecard } from "../ingest/cricket.js";
import { parseScorecard, playersByTeam, roster, scorecardToText } from "../ingest/scorecard.js";
import { poolsFrom } from "../pipeline/checks/options.js";
import { checkerModel, checkerProvider, getUsage, setUsageListener } from "../llm/client.js";
import { DUPLICATE_THRESHOLD } from "../pipeline/checks/duplicate.js";
import { extractFacts } from "../pipeline/extractFacts.js";
import { processFacts } from "../pipeline/processFact.js";
import { newRunId } from "../runId.js";
import { RejectReason } from "../schemas.js";

// End to end: match id -> scorecard (cached) -> facts -> per fact: write, check 1-3, store or reject
// (one retry). Prints every accepted question and every rejection, then pass rate and rejects by reason.

const NEAR_BAND = 0.05; // show duplicate-check pairs within this distance of the threshold

const matchId = process.argv[2];
if (!matchId) {
  console.error("Usage: npm run generate -- <matchId>   (see npm run matches)");
  process.exit(1);
}
const started = Date.now();
const runId = newRunId();
const db = await openDb();
setUsageListener((r) => recordCall(db, r)); // per-call tokens in llm_calls, for `npm run cost`

// 1. Scorecard and facts.
const sc = parseScorecard(await getScorecard(matchId));
const card = scorecardToText(sc);
const ctx = { header: card.header, players: playersByTeam(sc) };
const pools = poolsFrom(roster(sc));
console.log(`\n${card.header}\nResult: ${sc.status}\nRun: ${runId}   checker: ${checkerProvider()} ${checkerModel()}\n`);

const { facts, rejected: snippetRejects, overLimit } = await extractFacts(matchId, card, runId);
for (const r of snippetRejects) console.log(`FACT SKIPPED (${r.why}): ${r.statement}`);

// 2. All facts through write + checks, in batched rounds (round 2 = the one retry).
const stored = await storedForDuplicateCheck(db, matchId);
const storedBefore = stored.length;
const outcomes = await processFacts(facts, ctx, pools, db, stored, runId);

// 3. Print accepted questions and every rejected attempt.
const letter = (i: number) => String.fromCharCode(65 + i);
let n = 0;
for (const o of outcomes) {
  const tag = o.fact.id.split("-").at(-1);
  for (const a of o.attempts.filter((a) => a.outcome !== "accepted" && a.outcome !== "lifeline_only")) {
    console.log(`\n✗ [${tag} attempt ${a.attempt}] ${a.outcome.toUpperCase()}: ${a.question?.question ?? "(no question)"}`);
    console.log(`   ${a.explanation}`);
  }
  if (o.lifelineOnly) console.log(`\n→ [${tag}] Lifeline only (two-way answer): ${o.fact.statement}`);
  if (!o.accepted) continue;
  const q = o.accepted;
  console.log(`\n${++n}. ${q.question}${q.id.endsWith("-q2") ? "   (passed on retry)" : ""}`);
  q.options.forEach((opt, i) => console.log(`   ${i === q.answerIndex ? "✓" : " "} ${letter(i)}. ${opt}`));
  console.log(`   Fact ${tag}: ${o.fact.statement}`);
}

// 4. Duplicate-check pairs near the threshold (both sides), so the threshold can be judged.
const near = outcomes
  .flatMap((o) => o.attempts)
  .filter((a) => a.nearest && Math.abs(a.nearest.similarity - DUPLICATE_THRESHOLD) <= NEAR_BAND)
  .sort((a, b) => b.nearest!.similarity - a.nearest!.similarity);
console.log(`\n──────── duplicate check: pairs within ±${NEAR_BAND} of threshold ${DUPLICATE_THRESHOLD} ────────`);
if (near.length === 0) console.log("(none)");
for (const a of near) {
  const s = a.nearest!.similarity;
  console.log(`${s.toFixed(3)} ${s >= DUPLICATE_THRESHOLD ? "DUPLICATE" : "kept     "}  new: ${a.question?.question}`);
  console.log(`                 old: ${a.nearest!.question}`);
}

// 5. Totals.
const allAttempts = outcomes.flatMap((o) => o.attempts);
const accepted = outcomes.filter((o) => o.accepted);
const firstTry = outcomes.filter((o) => o.attempts[0]?.outcome === "accepted").length;
const byReason = (attempts: typeof allAttempts) =>
  Object.fromEntries(RejectReason.options.map((r) => [r, attempts.filter((a) => a.outcome === r).length]));
const finalRejects = outcomes.filter((o) => !o.accepted && !o.lifelineOnly).map((o) => o.attempts.at(-1)!);
const lifelineOnly = outcomes.filter((o) => o.lifelineOnly).length;
const verified = outcomes.filter((o) => o.verified).length;
const u = getUsage();
const pct = (a: number, b: number) => (b === 0 ? "n/a" : `${((100 * a) / b).toFixed(0)}%`);

const totals = {
  runId, matchId, checkerModel: checkerModel(), checkerProvider: checkerProvider(), duplicateThreshold: DUPLICATE_THRESHOLD,
  factsProposed: facts.length + snippetRejects.length + overLimit.length,
  factsKept: facts.length,
  snippetNotFound: snippetRejects.filter((r) => r.why === "snippet_not_found").length,
  rankingWithoutRankLine: snippetRejects.filter((r) => r.why === "ranking_without_rank_line").length,
  questionAttempts: allAttempts.length,
  acceptedFirstTry: firstTry,
  acceptedOnRetry: accepted.length - firstTry,
  accepted: accepted.length,
  lifelineOnly,
  factsVerified: verified,
  rejectedFinal: finalRejects.length,
  passRateFirstTry: facts.length ? firstTry / facts.length : null,
  passRateFinal: facts.length ? accepted.length / facts.length : null,
  rejectsByReasonAllAttempts: byReason(allAttempts),
  rejectsByReasonFinal: byReason(finalRejects),
  storedQuestionsBefore: storedBefore,
  llmCalls: u.calls, inputTokens: u.inputTokens, outputTokens: u.outputTokens, thinkingTokens: u.thinkingTokens, embeddingCalls: u.embeddingCalls,
  byProvider: u.byProvider,
  seconds: (Date.now() - started) / 1000,
};
await mkdir("metrics", { recursive: true });
await writeFile(`metrics/generate-${runId}.json`, JSON.stringify(totals, null, 2) + "\n");
await mkdir("logs/generate", { recursive: true });
await writeFile(`logs/generate/${matchId}-${runId}.json`, JSON.stringify({ totals, facts, snippetRejects, outcomes }, null, 2));

console.log(`\n──────── totals ────────`);
console.log(`Facts:              ${facts.length} kept of ${totals.factsProposed} proposed (snippet not found: ${totals.snippetNotFound}, ranking without RANK line: ${totals.rankingWithoutRankLine})`);
console.log(`Accepted:           ${accepted.length} of ${facts.length} facts (${pct(accepted.length, facts.length)})  first try: ${firstTry} (${pct(firstTry, facts.length)})  on retry: ${totals.acceptedOnRetry}`);
console.log(`Lifeline only:      ${lifelineOnly} (two-way answers, verified, not served as MCQ)`);
console.log(`Facts verified:     ${verified} of ${facts.length} (usable for Pair It / Lifeline)`);
console.log(`Rejected (final):   ${finalRejects.length}  ${JSON.stringify(totals.rejectsByReasonFinal)}`);
console.log(`Rejects, all tries: ${JSON.stringify(totals.rejectsByReasonAllAttempts)}  (${allAttempts.length} attempts)`);
console.log(`Bank (this match):  ${storedBefore} questions before, ${storedBefore + accepted.length} after`);
console.log(`Tokens:             in=${u.inputTokens} out=${u.outputTokens} over ${u.calls} LLM calls, ${u.embeddingCalls} embedding calls`);
console.log(`Time:               ${totals.seconds.toFixed(1)} s`);
console.log(`Saved:              metrics/generate-${runId}.json, logs/generate/${matchId}-${runId}.json`);
