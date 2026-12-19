// Types and calls for the Hono API. The feed has no answers; the server grades every answer.

export type DifficultyParts = { fame: number; questionType: string; prominence: string };
type Base = { id: string; matchName: string; difficulty: number; difficultyLabel: "Easy" | "Medium" | "Hard"; difficultyParts: DifficultyParts };
export type McqItem = Base & { type: "mcq"; payload: { question: string; options: string[] } };
export type PairItItem = Base & { type: "pairit"; payload: { title: string; players: string[]; stats: string[] } };
// Lifeline: the name is not in the feed, only its tile pattern ("_____ ______") and the number of lives.
export type LifelineItem = Base & { type: "lifeline"; payload: { clue: string; answerKind: "player"; pattern: string; lives: number } };
export type Item = McqItem | PairItItem | LifelineItem;

export type Choice = { answerIndex: number } | { pairs: { player: string; stat: string }[] } | { letters: string[] };
export type Graded = { correct: boolean; perPair?: boolean[]; answer: any; explanation: string };

// 50 is the API's maximum. It was 30, which is why the counter showed 30 when the bank had 31 items.
export async function fetchFeed(difficulty: number | null, limit = 50): Promise<Item[]> {
  const q = new URLSearchParams({ limit: String(limit) });
  if (difficulty !== null) q.set("difficulty", String(difficulty));
  const res = await fetch(`/feed?${q}`);
  if (!res.ok) throw new Error(`feed: HTTP ${res.status}`);
  return (await res.json()).items;
}

/** Lifeline: where a guessed letter appears in the hidden name (empty = wrong guess). */
export async function guessLetter(itemId: string, letter: string): Promise<number[]> {
  const res = await fetch("/lifeline/letter", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ itemId, letter }),
  });
  if (!res.ok) throw new Error(`lifeline/letter: HTTP ${res.status}`);
  return (await res.json()).positions;
}

export async function postAnswer(itemId: string, choice: Choice, timeMs: number): Promise<Graded> {
  const res = await fetch("/answers", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ itemId, choice, timeMs, playerId: playerId() }),
  });
  if (!res.ok) throw new Error(`answers: HTTP ${res.status}`);
  return res.json();
}

// ── Playtest: anonymous player id + "did you watch the match?" (asked once, on first visit) ──

export type Watched = "yes" | "highlights" | "no";
const WATCHED_KEY = "ft-watched";

/** A random id, made once and kept in localStorage. Nothing personal. (Key name kept from the first
 *  demo, so earlier testers keep their id.) */
export function playerId(): string {
  let id = localStorage.getItem("ft-session");
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem("ft-session", id);
  }
  return id;
}

export function storedWatched(): Watched | null {
  const w = localStorage.getItem(WATCHED_KEY);
  return w === "yes" || w === "highlights" || w === "no" ? w : null;
}

/** Saved on the server first; only then remembered here, so a failed request asks again next time. */
export async function postWatched(watched: Watched, matchName: string): Promise<void> {
  const res = await fetch("/players", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: playerId(), watched, matchName }),
  });
  if (!res.ok) throw new Error(`players: HTTP ${res.status}`);
  localStorage.setItem(WATCHED_KEY, watched);
}
