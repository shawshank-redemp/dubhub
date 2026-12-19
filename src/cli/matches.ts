import { listFinishedMatches } from "../ingest/cricket.js";

// Prints recently finished matches so you can pick an id for `npm run generate -- <id>`.
// `npm run matches -- 4` reads 4 pages of 25 (1 hit per page not yet cached today).
const matches = await listFinishedMatches(Number(process.argv[2] ?? 1));
for (const m of matches) {
  const card = m.fantasyEnabled ? "" : "  (scorecard may be missing)";
  console.log(`${m.id}  ${m.matchType.padEnd(4)} ${m.date}  ${m.name}\n${" ".repeat(38)}${m.status}${card}`);
}
console.log(`\n${matches.length} finished matches`);
