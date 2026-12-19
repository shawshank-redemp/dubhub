import { getScorecard } from "../ingest/cricket.js";

// Fetches one scorecard (or reads it from data/raw/ if already cached).
const matchId = process.argv[2];
if (!matchId) {
  console.error("Usage: npm run fetch -- <matchId>   (see npm run matches)");
  process.exit(1);
}
const body = await getScorecard(matchId);
console.log(`top-level keys: ${Object.keys(body).join(", ")}`);
