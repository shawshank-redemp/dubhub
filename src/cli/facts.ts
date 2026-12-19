import { mkdir, writeFile } from "node:fs/promises";
import { getScorecard } from "../ingest/cricket.js";
import { parseScorecard, scorecardToText } from "../ingest/scorecard.js";
import { getUsage } from "../llm/client.js";
import { extractFacts } from "../pipeline/extractFacts.js";
import { newRunId } from "../runId.js";

// Step 5 on its own: scorecard -> facts, with the snippet check. Prints every fact and every reject.
const matchId = process.argv[2];
if (!matchId) {
  console.error("Usage: npm run facts -- <matchId>   (see npm run matches)");
  process.exit(1);
}

const card = scorecardToText(parseScorecard(await getScorecard(matchId)));
console.log(`Scorecard text: ${card.lines.length} lines\n`);

const { facts, rejected, overLimit } = await extractFacts(matchId, card, newRunId());

// Save every run so model errors can be studied (and copied into eval/) later.
await mkdir("logs/facts", { recursive: true });
const saved = `logs/facts/${matchId}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
await writeFile(saved, JSON.stringify({ facts, rejected, overLimit }, null, 2));

for (const f of facts) {
  console.log(`${f.id}  ${f.statement}`);
  for (const s of f.sourceSnippets) console.log(`    ↳ ${s}`);
}
for (const r of rejected) {
  console.log(`\nREJECTED (snippet not found)  ${r.statement}`);
  for (const s of r.missingSnippets) console.log(`    ✗ ${s}`);
}
for (const d of overLimit) console.log(`\nOVER LIMIT (not used)  ${d.statement}`);

const u = getUsage();
const proposed = facts.length + rejected.length + overLimit.length;
console.log(`\nFacts proposed: ${proposed}  kept: ${facts.length}  snippet not found: ${rejected.length}  over limit: ${overLimit.length}`);
console.log(`Saved: ${saved}`);
console.log(`Tokens: in=${u.inputTokens} out=${u.outputTokens} thinking=${u.thinkingTokens} (${u.calls} call)`);
