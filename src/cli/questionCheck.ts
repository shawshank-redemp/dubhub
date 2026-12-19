import { getScorecard } from "../ingest/cricket.js";
import { parseScorecard, playersByTeam, scorecardToText } from "../ingest/scorecard.js";
import { getUsage } from "../llm/client.js";
import { writeQuestion } from "../pipeline/writeQuestion.js";
import type { Fact } from "../schemas.js";

// Step 6 on its own: writes questions for 3 hand-verified facts from the cached
// J&K vs Mumbai match, so testing the writer does not need an extraction call.
const MATCH_ID = "c01bee15-ee17-456a-bf86-f90fccff1422";
const sc = parseScorecard(await getScorecard(MATCH_ID));
const card = scorecardToText(sc);
const line = (prefix: string) => {
  const found = card.lines.find((l) => l.startsWith(prefix));
  if (!found) throw new Error(`fixture line not found: ${prefix}`);
  return found;
};

const facts: Fact[] = [
  { id: `${MATCH_ID}-t1`, matchId: MATCH_ID, statement: "Shubham Khajuria was the top scorer for Jammu and Kashmir with 61 runs.",
    sourceSnippets: card.lines.filter((l) => l.startsWith("BAT Jammu and Kashmir:")) },
  { id: `${MATCH_ID}-t2`, matchId: MATCH_ID, statement: "Shubham Khajuria was dismissed lbw by bowler Shivam Dube.",
    sourceSnippets: [line("BAT Jammu and Kashmir: Shubham Khajuria")] },
  { id: `${MATCH_ID}-t3`, matchId: MATCH_ID, statement: "Umran Malik had the most expensive bowling economy in the match at 9.2 runs per over.",
    sourceSnippets: card.lines.filter((l) => l.startsWith("BOWL ")) },
];

for (const fact of facts) {
  const { question: q, coreQuestion } = await writeQuestion(fact, { header: card.header, players: playersByTeam(sc) });
  console.log(`\nQ: ${q.question}\n   core: ${coreQuestion}`);
  q.options.forEach((o, i) => console.log(`   ${i === q.answerIndex ? "✓" : " "} ${String.fromCharCode(65 + i)}. ${o}`));
  console.log(`   answerIndex=${q.answerIndex}   fact: ${fact.statement}`);
}
const u = getUsage();
console.log(`\nTokens: in=${u.inputTokens} out=${u.outputTokens} (${u.calls} calls)`);
