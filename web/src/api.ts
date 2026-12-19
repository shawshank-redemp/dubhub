// Types and calls for the Hono API. The feed has no answers; the server grades every answer.

export type DifficultyParts = { fame: number; questionType: string; prominence: string };
type Base = { id: string; matchName: string; difficulty: number; difficultyParts: DifficultyParts };
export type McqItem = Base & { type: "mcq"; payload: { question: string; options: string[] } };
export type PairItItem = Base & { type: "pairit"; payload: { title: string; players: string[]; stats: string[] } };
export type LifelineItem = Base & { type: "lifeline"; payload: { clue: string; answerKind: "player" | "team" } };
export type Item = McqItem | PairItItem | LifelineItem;

export type Choice = { answerIndex: number } | { pairs: { player: string; stat: string }[] } | { knew: boolean };
export type Graded = { correct: boolean; perPair?: boolean[]; answer: any; explanation: string };

export async function fetchFeed(difficulty: number | null, limit = 30): Promise<Item[]> {
  const q = new URLSearchParams({ limit: String(limit) });
  if (difficulty !== null) q.set("difficulty", String(difficulty));
  const res = await fetch(`/feed?${q}`);
  if (!res.ok) throw new Error(`feed: HTTP ${res.status}`);
  return (await res.json()).items;
}

export async function postAnswer(itemId: string, choice: Choice, timeMs: number): Promise<Graded> {
  const res = await fetch("/answers", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ itemId, choice, timeMs, sessionId: sessionId() }),
  });
  if (!res.ok) throw new Error(`answers: HTTP ${res.status}`);
  return res.json();
}

function sessionId(): string {
  let id = localStorage.getItem("ft-session");
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem("ft-session", id);
  }
  return id;
}
