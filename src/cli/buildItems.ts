import { mkdir, readFile, writeFile } from "node:fs/promises";
import { allItems, deleteItemsExcept, openDb, upsertItem, type ItemRow } from "../db.js";
import { parseScorecard } from "../ingest/scorecard.js";
import { difficultyModel, getUsage } from "../llm/client.js";
import { buildItemsForMatch } from "../pipeline/buildItems.js";
import { rateDifficulty } from "../pipeline/difficulty.js";

// `npm run build:items [matchId ...]` (default: every match that has facts)
// Builds MCQ / Pair It / Lifeline items, scores difficulty (one LLM call per new or changed item),
// stores them in `items`, and exports data/seed/items.json, which `npm run seed` loads into the deployed DB.
// SEED_MATCHES=<id,id> limits the export to those matches (the bank itself keeps everything), so a match
// whose items are not ready to ship stays out of the seed until it is reprocessed.

const db = await openDb();
const ids = process.argv.slice(2).length
  ? process.argv.slice(2)
  : (await db.execute(`SELECT DISTINCT match_id FROM facts`)).rows.map((r) => String(r.match_id));

const existing = new Map((await allItems(db)).map((i) => [i.id, i]));
let rated = 0, reused = 0;

for (const matchId of ids) {
  const sc = parseScorecard(JSON.parse(await readFile(`data/raw/${matchId}.json`, "utf8")));
  const { items, dropped } = await buildItemsForMatch(db, sc);
  console.log(`\n${sc.name}\n  built: ${count(items)}  dropped: ${dropped.length}`);
  for (const d of dropped) console.log(`   - ${d.kind}: ${d.why}`);

  for (const item of items) {
    const prev = existing.get(item.id);
    // Same item text as last time -> keep its difficulty (no LLM call). Pair It compares pairs, not shuffle order.
    const same = prev && JSON.stringify(canonical(prev)) === JSON.stringify(canonical(item));
    let difficulty_parts: unknown, difficulty: number;
    if (same) {
      ({ difficulty, difficulty_parts } = prev);
      reused++;
    } else {
      const parts = await rateDifficulty(item.id, sc.name, describe(item));
      difficulty = parts.score;
      difficulty_parts = parts;
      rated++;
    }
    await upsertItem(db, { ...(same ? { ...item, payload: prev.payload } : item), difficulty, difficulty_parts });
  }
  // An item that is no longer built (e.g. now filtered out) must leave the bank too.
  const removed = await deleteItemsExcept(db, items.map((i) => i.id), [matchId]);
  if (removed) console.log(`  removed ${removed} items that are no longer built`);
}

// Export for the deploy seed: every match, or only SEED_MATCHES if set.
const seedMatches = (process.env.SEED_MATCHES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const all = (await allItems(db)).filter((i) => !seedMatches.length || seedMatches.includes(i.match_id));
await mkdir("data/seed", { recursive: true });
await writeFile("data/seed/items.json", JSON.stringify(all, null, 2) + "\n");
if (seedMatches.length) console.log(`\nSeed limited to SEED_MATCHES: ${seedMatches.join(", ")}`);

const u = getUsage();
console.log(`\nItems in seed: ${count(all)}`);
const buckets = [0, 0.2, 0.4, 0.6, 0.8, 1.01];
console.log("Difficulty spread:");
for (let i = 0; i < buckets.length - 1; i++) {
  const inB = all.filter((x) => x.difficulty >= buckets[i]! && x.difficulty < buckets[i + 1]!);
  console.log(`  ${buckets[i]!.toFixed(1)}-${Math.min(1, buckets[i + 1]!).toFixed(1)}  ${"█".repeat(inB.length)} ${inB.length}  ${count(inB)}`);
}
console.log(`Difficulty calls: ${rated} new, ${reused} reused. Tokens: in=${u.inputTokens} out=${u.outputTokens}`);
console.log("Saved data/seed/items.json");

// Metrics snapshot of the whole bank (facts -> questions -> items), so the numbers exist even when a
// generate run was cut short and wrote no metrics of its own.
const byType = (t: string) => all.filter((i) => i.type === t).length;
const snapshot = {
  at: new Date().toISOString(),
  difficultyModel: difficultyModel(),
  seedMatches: seedMatches.length ? seedMatches : "all",
  facts: (await db.execute(`SELECT match_id, outcome, COUNT(*) AS n FROM facts GROUP BY match_id, outcome`)).rows,
  rejectedQuestions: (await db.execute(`SELECT reason, final, COUNT(*) AS n FROM rejected GROUP BY reason, final`)).rows,
  items: { mcq: byType("mcq"), pairit: byType("pairit"), lifeline: byType("lifeline"), total: all.length },
  difficulty: {
    buckets: buckets.slice(0, -1).map((lo, i) => ({ from: lo, n: all.filter((x) => x.difficulty >= lo && x.difficulty < buckets[i + 1]!).length })),
    min: Math.min(...all.map((x) => x.difficulty)),
    max: Math.max(...all.map((x) => x.difficulty)),
    mean: Math.round((all.reduce((t, x) => t + x.difficulty, 0) / all.length) * 100) / 100,
  },
  difficultyCalls: { new: rated, reused, inputTokens: u.inputTokens, outputTokens: u.outputTokens },
};
await mkdir("metrics", { recursive: true });
const metricsPath = `metrics/items-${snapshot.at.slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}.json`;
await writeFile(metricsPath, JSON.stringify(snapshot, null, 2) + "\n");
console.log(`Saved ${metricsPath}`);

function count(items: { type: string }[]): string {
  const c = (t: string) => items.filter((i) => i.type === t).length;
  return `mcq ${c("mcq")}, pairit ${c("pairit")}, lifeline ${c("lifeline")}`;
}

/** The text the difficulty rater sees: the item and its answer. */
function describe(item: Omit<ItemRow, "difficulty" | "difficulty_parts">): string {
  const p = item.payload as any, a = item.answer as any;
  if (item.type === "mcq") return `Multiple choice: ${p.question}\nOptions: ${p.options.join(" | ")}\nCorrect: ${p.options[a.answerIndex]}`;
  if (item.type === "pairit") return `Match each player to their performance:\n${a.pairs.map((x: any) => `${x.player} = ${x.stat}`).join("\n")}`;
  return `Guess the ${p.answerKind} from this clue: ${p.clue}\nAnswer: ${a.answer}`;
}

function canonical(item: { type: string; answer: unknown; explanation: string; payload: unknown }) {
  if (item.type !== "pairit") return { payload: item.payload, answer: item.answer };
  return { answer: item.answer, explanation: item.explanation };
}
