import { mkdir, writeFile } from "node:fs/promises";
import { openDb, recordCall } from "../db.js";
import { getScorecard } from "../ingest/cricket.js";
import { parseScorecard, scorecardToText } from "../ingest/scorecard.js";
import { setUsageListener } from "../llm/client.js";
import { extractFacts } from "../pipeline/extractFacts.js";
import { newRunId } from "../runId.js";

// `npm run extract:only -- <matchId> [...]`  (set DB_PATH to a scratch file; EXTRACT_LINE_REFS=1 for the variant)
// Runs only fact extraction on cached scorecards, records each call in llm_calls, and reports what the
// checks in extractFacts kept. Used to compare the quoted-snippet prompt with the line-number prompt.

const db = await openDb();
setUsageListener((r) => recordCall(db, r));
const runId = newRunId();
const variant = process.env.EXTRACT_LINE_REFS === "1" ? "line-refs" : "quoted-snippets";
const out = [];
for (const matchId of process.argv.slice(2)) {
  const card = scorecardToText(parseScorecard(await getScorecard(matchId)));
  const r = await extractFacts(matchId, card, runId);
  const row = {
    matchId, kept: r.facts.length, snippetNotFound: r.rejected.filter((x) => x.why === "snippet_not_found").length,
    rankingWithoutRankLine: r.rejected.filter((x) => x.why === "ranking_without_rank_line").length, overLimit: r.overLimit.length,
    facts: r.facts.map((f) => ({ statement: f.statement, evidence: f.sourceSnippets })),
  };
  console.log(`${variant} ${matchId.slice(0, 8)}: kept ${row.kept}, snippet not found ${row.snippetNotFound}, ranking without RANK ${row.rankingWithoutRankLine}, over limit ${row.overLimit}`);
  out.push(row);
}
await mkdir("logs/extract-compare", { recursive: true });
await writeFile(`logs/extract-compare/${variant}-${runId}.json`, JSON.stringify(out, null, 2));
console.log(`Saved logs/extract-compare/${variant}-${runId}.json`);
db.close();
