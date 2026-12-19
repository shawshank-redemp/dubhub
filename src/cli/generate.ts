import { mkdir, writeFile } from "node:fs/promises";
import { getScorecard } from "../ingest/cricket.js";
import { parseScorecard, playersByTeam, scorecardToText } from "../ingest/scorecard.js";
import { getUsage } from "../llm/client.js";
import { extractFacts } from "../pipeline/extractFacts.js";
import { writeQuestion } from "../pipeline/writeQuestion.js";
import type { Fact, Question } from "../schemas.js";

// Phase 1 end to end: match id -> scorecard (cached) -> facts -> one question per fact.
// Prints every question with its options, the correct answer and the fact behind it,
// then totals. A fact whose question fails is printed and counted, and the run goes on.

const matchId = process.argv[2];
if (!matchId) {
  console.error("Usage: npm run generate -- <matchId>   (see npm run matches)");
  process.exit(1);
}
const started = Date.now();

// 1. Scorecard (from data/raw/ if already fetched).
const sc = parseScorecard(await getScorecard(matchId));
const card = scorecardToText(sc);
const ctx = { header: card.header, players: playersByTeam(sc) };
console.log(`\n${card.header}\nResult: ${sc.status}\n`);

// 2. Facts.
const { facts, rejected, overLimit } = await extractFacts(matchId, card);
for (const r of rejected) console.log(`SNIPPET NOT FOUND, fact skipped: ${r.statement}`);

// 3. One question per fact, one call at a time (free tiers have low requests/minute limits).
const questions: { question: Question; fact: Fact }[] = [];
const failed: { fact: Fact; error: string }[] = [];
for (const fact of facts) {
  try {
    questions.push({ question: await writeQuestion(fact, ctx), fact });
  } catch (err) {
    failed.push({ fact, error: (err as Error).message });
  }
}

// 4. Print.
questions.forEach(({ question: q, fact }, n) => {
  console.log(`\n${n + 1}. ${q.question}`);
  q.options.forEach((o, i) => console.log(`   ${i === q.answerIndex ? "✓" : " "} ${String.fromCharCode(65 + i)}. ${o}`));
  console.log(`   Answer: ${String.fromCharCode(65 + q.answerIndex)} (${q.options[q.answerIndex]})`);
  console.log(`   Fact ${fact.id.split("-").at(-1)}: ${fact.statement}`);
  console.log(`   Evidence: ${fact.sourceSnippets.length === 1 ? fact.sourceSnippets[0] : `${fact.sourceSnippets.length} scorecard lines`}`);
});
for (const f of failed) console.log(`\nQUESTION FAILED for ${f.fact.id}: ${f.error}`);

// 5. Save the run, then totals.
const u = getUsage();
const seconds = ((Date.now() - started) / 1000).toFixed(1);
const totals = {
  factsProposed: facts.length + rejected.length + overLimit.length,
  factsKept: facts.length,
  snippetNotFound: rejected.length,
  overLimit: overLimit.length,
  questionsWritten: questions.length,
  questionsFailed: failed.length,
  llmCalls: u.calls,
  inputTokens: u.inputTokens,
  outputTokens: u.outputTokens,
  thinkingTokens: u.thinkingTokens,
  seconds: Number(seconds),
};
await mkdir("logs/generate", { recursive: true });
const saved = `logs/generate/${matchId}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
await writeFile(saved, JSON.stringify({ matchId, totals, facts, rejected, overLimit, questions, failed }, null, 2));

console.log(`\n──────── totals ────────`);
console.log(`Facts extracted:    ${totals.factsKept} kept of ${totals.factsProposed} proposed (snippet not found: ${totals.snippetNotFound}, over limit: ${totals.overLimit})`);
console.log(`Questions written:  ${totals.questionsWritten} (failed: ${totals.questionsFailed})`);
console.log(`Tokens:             in=${u.inputTokens} out=${u.outputTokens} thinking=${u.thinkingTokens} over ${u.calls} LLM calls`);
console.log(`Time:               ${seconds} s`);
console.log(`Saved:              ${saved}`);
