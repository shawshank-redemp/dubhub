import { Hono } from "hono";
import { z } from "zod";
import { allItems, answerStats, insertAnswer, type Db, type ItemRow } from "../db.js";

// The HTTP API.
//   GET  /feed?difficulty=0-1&limit=1-50   mixed MCQ / Pair It / Lifeline, closest to the requested difficulty
//   POST /answers                          logs an answer; the SERVER decides if it is correct
//   GET  /stats                            how many answers so far (for the demo footer)
// The feed never contains answers: correctness is computed here, so the page cannot be trusted to grade itself.

const FeedQuery = z.object({
  difficulty: z.coerce.number().min(0).max(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const AnswerBody = z.object({
  itemId: z.string().min(1),
  sessionId: z.string().min(1).max(100),
  timeMs: z.number().min(0).max(30 * 60 * 1000),
  choice: z.union([
    z.object({ answerIndex: z.number().int().min(0).max(3) }), // mcq
    z.object({ pairs: z.array(z.object({ player: z.string(), stat: z.string() })).length(4) }), // pairit
    z.object({ knew: z.boolean() }), // lifeline: self-reported after the reveal
  ]),
});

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

  app.post("/answers", async (c) => {
    const body = AnswerBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }, 400);
    const item = byId.get(body.data.itemId);
    if (!item) return c.json({ error: "unknown itemId" }, 404);

    const graded = grade(item, body.data.choice);
    if (!graded) return c.json({ error: `choice does not fit a ${item.type} item` }, 400);
    const id = await insertAnswer(db, { itemId: item.id, sessionId: body.data.sessionId, choice: body.data.choice, correct: graded.correct, timeMs: body.data.timeMs });
    return c.json({ answerId: id, ...graded, answer: item.answer, explanation: item.explanation });
  });

  app.get("/stats", async (c) => c.json(await answerStats(db)));
  return app;
}

/**
 * Closest to the target difficulty first, then mixed by type (round-robin) so the feed is not
 * 10 MCQs in a row. No target -> easy to hard.
 */
export function pickFeed(items: ItemRow[], target: number | undefined, limit: number): ItemRow[] {
  const sorted = [...items].sort((a, b) =>
    target === undefined ? a.difficulty - b.difficulty : Math.abs(a.difficulty - target) - Math.abs(b.difficulty - target),
  );
  const candidates = sorted.slice(0, Math.max(limit * 2, limit));
  const queues = (["mcq", "pairit", "lifeline"] as const).map((t) => candidates.filter((i) => i.type === t));
  const out: ItemRow[] = [];
  while (out.length < limit && queues.some((q) => q.length)) {
    for (const q of queues) if (q.length && out.length < limit) out.push(q.shift()!);
  }
  return out;
}

function publicItem(i: ItemRow) {
  const d = i.difficulty_parts as { fame: number; questionType: string; prominenceTier: string };
  return {
    id: i.id, type: i.type, matchName: i.match_name, payload: i.payload,
    difficulty: i.difficulty, difficultyParts: { fame: d.fame, questionType: d.questionType, prominence: d.prominenceTier },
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
  if (item.type === "lifeline" && "knew" in choice) return { correct: choice.knew };
  return null;
}
