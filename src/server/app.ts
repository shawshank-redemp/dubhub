import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { z } from "zod";
import { allItems, insertAnswer, playtestStats, upsertPlayer, type Db, type ItemRow } from "../db.js";
import { band } from "../difficultyBand.js";
import { gradeLetters, LIVES, pattern, positions } from "./lifeline.js";
import { renderStats } from "./statsPage.js";

// The HTTP API.
//   GET  /feed?difficulty=0-1&limit=1-50   mixed MCQ / Pair It / Lifeline, closest to the requested difficulty
//   POST /lifeline/letter                  where one guessed letter appears in a Lifeline name
//   POST /players                          first visit: did this anonymous player watch the match?
//   POST /answers                          logs an answer; the SERVER decides if it is correct
//   GET  /stats?key=<STATS_KEY>            private playtest page (404 without the right key)
// The feed never contains answers: correctness is computed here, so the page cannot be trusted to grade itself.

const FeedQuery = z.object({
  difficulty: z.coerce.number().min(0).max(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const Letter = z.string().regex(/^\p{L}$/u, "one letter");

const PlayerId = z.string().min(8).max(100); // random id from the browser's localStorage

const PlayerBody = z.object({
  playerId: PlayerId,
  watched: z.enum(["yes", "highlights", "no"]),
  matchName: z.string().min(1).max(200),
});

const AnswerBody = z.object({
  itemId: z.string().min(1),
  playerId: PlayerId,
  timeMs: z.number().min(0).max(30 * 60 * 1000),
  choice: z.union([
    z.object({ answerIndex: z.number().int().min(0).max(3) }), // mcq
    z.object({ pairs: z.array(z.object({ player: z.string(), stat: z.string() })).length(4) }), // pairit
    z.object({ letters: z.array(Letter).max(26) }), // lifeline: every letter guessed, in order
  ]),
});

const LetterBody = z.object({ itemId: z.string().min(1), letter: Letter });

export async function createApp(db: Db): Promise<Hono> {
  const app = new Hono();
  // Items change only on deploy, so they are read once (one query at start, none per request).
  const items = await allItems(db);
  const byId = new Map(items.map((i) => [i.id, i]));

  app.get("/health", (c) => c.json({ ok: true, items: items.length }));

  app.get("/feed", (c) => {
    const q = FeedQuery.safeParse(c.req.query());
    if (!q.success) return c.json({ error: q.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }, 400);
    const picked = pickFeed(items, q.data.difficulty, q.data.limit);
    return c.json({ items: picked.map(publicItem) });
  });

  // Lifeline game: no answer in the feed, so each guessed letter is checked here.
  app.post("/lifeline/letter", async (c) => {
    const body = LetterBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }, 400);
    const item = byId.get(body.data.itemId);
    if (!item || item.type !== "lifeline") return c.json({ error: "unknown lifeline itemId" }, 404);
    return c.json({ positions: positions(lifelineAnswer(item), body.data.letter) });
  });

  app.post("/players", async (c) => {
    const body = PlayerBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }, 400);
    await upsertPlayer(db, { id: body.data.playerId, watched: body.data.watched, matchName: body.data.matchName });
    return c.json({ ok: true });
  });

  app.post("/answers", async (c) => {
    const body = AnswerBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }, 400);
    const item = byId.get(body.data.itemId);
    if (!item) return c.json({ error: "unknown itemId" }, 404);

    const graded = grade(item, body.data.choice);
    if (!graded) return c.json({ error: `choice does not fit a ${item.type} item` }, 400);
    const id = await insertAnswer(db, {
      itemId: item.id, playerId: body.data.playerId, choice: body.data.choice, correct: graded.correct, timeMs: body.data.timeMs,
      itemType: item.type, difficulty: item.difficulty, // kept with the answer: a later seed may change the item
    });
    return c.json({ answerId: id, ...graded, answer: item.answer, explanation: item.explanation });
  });

  // Private: without STATS_KEY set, or with a wrong key, the page does not exist (404, not 401).
  app.get("/stats", async (c) => {
    if (!keyMatches(c.req.query("key"), process.env.STATS_KEY)) return c.notFound();
    c.header("Cache-Control", "no-store");
    c.header("X-Robots-Tag", "noindex");
    c.header("Referrer-Policy", "no-referrer"); // the key is in the URL: never send it on as a referrer
    return c.html(renderStats(await playtestStats(db)));
  });
  return app;
}

/** Two items built from the same fact are never within this many cards of each other. */
export const FACT_GAP = 5;

/**
 * Closest to the target difficulty first, then mixed by type (round-robin) so the feed is not
 * 10 MCQs in a row, then spaced so no fact repeats within FACT_GAP cards (an MCQ and a Lifeline
 * from the same fact back to back give each other away). No target -> easy to hard.
 */
export function pickFeed(items: ItemRow[], target: number | undefined, limit: number): ItemRow[] {
  const sorted = [...items].sort((a, b) =>
    target === undefined ? a.difficulty - b.difficulty : Math.abs(a.difficulty - target) - Math.abs(b.difficulty - target),
  );
  const candidates = sorted.slice(0, limit * 2);
  const queues = (["mcq", "pairit", "lifeline"] as const).map((t) => candidates.filter((i) => i.type === t));
  const mixed: ItemRow[] = [];
  while (queues.some((q) => q.length)) {
    for (const q of queues) if (q.length) mixed.push(q.shift()!);
  }
  return spaceByFact(mixed, limit);
}

/**
 * Greedy: take the first item (in preference order) that shares no fact with the last FACT_GAP cards.
 * If nothing fits, the feed ends there: a shorter feed is better than a repeat that gives an answer away.
 */
export function spaceByFact(ordered: ItemRow[], limit: number): ItemRow[] {
  const out: ItemRow[] = [];
  const pending = [...ordered];
  while (out.length < limit && pending.length) {
    const recent = new Set(out.slice(-FACT_GAP).flatMap((i) => i.fact_ids));
    const k = pending.findIndex((i) => !i.fact_ids.some((f) => recent.has(f)));
    if (k < 0) break;
    out.push(pending.splice(k, 1)[0]!);
  }
  return out;
}

function publicItem(i: ItemRow) {
  const d = i.difficulty_parts as { fame: number; questionType: string; prominenceTier: string };
  // A Lifeline goes out as its tile pattern only; the name stays on the server.
  const payload = i.type === "lifeline" ? { ...(i.payload as object), pattern: pattern(lifelineAnswer(i)), lives: LIVES } : i.payload;
  return {
    id: i.id, type: i.type, matchName: i.match_name, payload,
    difficulty: i.difficulty, difficultyLabel: band(i.difficulty), difficultyParts: { fame: d.fame, questionType: d.questionType, prominence: d.prominenceTier },
  };
}

type Choice = z.infer<typeof AnswerBody>["choice"];
function grade(item: ItemRow, choice: Choice): { correct: boolean; perPair?: boolean[] } | null {
  if (item.type === "mcq" && "answerIndex" in choice) {
    return { correct: choice.answerIndex === (item.answer as { answerIndex: number }).answerIndex };
  }
  if (item.type === "pairit" && "pairs" in choice) {
    const truth = new Map((item.answer as { pairs: { player: string; stat: string }[] }).pairs.map((p) => [p.player, p.stat]));
    const perPair = choice.pairs.map((p) => truth.get(p.player) === p.stat);
    return { correct: perPair.every(Boolean), perPair };
  }
  if (item.type === "lifeline" && "letters" in choice) return { correct: gradeLetters(lifelineAnswer(item), choice.letters).correct };
  return null;
}

const lifelineAnswer = (item: ItemRow) => (item.answer as { answer: string }).answer;

/** Constant-time compare (hashing first makes both sides the same length). */
function keyMatches(given: string | undefined, secret: string | undefined): boolean {
  if (!secret || !given) return false;
  const h = (x: string) => createHash("sha256").update(x).digest();
  return timingSafeEqual(h(given), h(secret));
}
