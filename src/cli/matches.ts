import { listFinishedMatches } from "../ingest/cricket.js";

// Prints recently finished matches so you can pick an id for `npm run generate -- <id>`.
const matches = await listFinishedMatches();
for (const m of matches) {
  const card = m.fantasyEnabled ? "" : "  (scorecard may be missing)";
  console.log(`${m.id}  ${m.matchType.padEnd(4)} ${m.date}  ${m.name}\n${" ".repeat(38)}${m.status}${card}`);
}
console.log(`\n${matches.length} finished matches`);
