import type { CheckResult } from "./types.js";

// Check 3, duplicate: cosine similarity between this question's embedding and every stored
// question FROM THE SAME MATCH. Brute force is fine at this size; with Postgres this becomes
// a pgvector query. What we embed matters more than the threshold (see NOTES.md):
//   - the match context ("In the Vijay Hazare Trophy ... between J&K and Mumbai") is shared by
//     every question of a match, so it is removed (the writer returns a `coreQuestion`),
//   - the correct answer is added, so "highest strike rate" vs "lowest strike rate" stay apart.

/**
 * At or above this similarity the question is rejected as a duplicate.
 * Picked from real data: see NOTES.md, "Duplicate threshold".
 */
export const DUPLICATE_THRESHOLD = 0.92;

export type Stored = { id: string; question: string; embedding: Float32Array };
export type Nearest = { id: string; question: string; similarity: number } | null;

export function checkDuplicate(embedding: Float32Array, stored: Stored[]): CheckResult & { nearest: Nearest } {
  const nearest = findNearest(embedding, stored);
  if (nearest && nearest.similarity >= DUPLICATE_THRESHOLD) {
    return {
      ok: false,
      reason: "duplicate",
      explanation: `similarity ${nearest.similarity.toFixed(3)} >= ${DUPLICATE_THRESHOLD} with ${nearest.id}: "${nearest.question}"`,
      nearest,
    };
  }
  return { ok: true, nearest };
}

export function findNearest(embedding: Float32Array, stored: Stored[]): Nearest {
  let best: Nearest = null;
  for (const s of stored) {
    const similarity = cosine(embedding, s.embedding);
    if (!best || similarity > best.similarity) best = { id: s.id, question: s.question, similarity };
  }
  return best;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Text we embed: the match-free core question plus its correct answer. */
export function embeddingText(coreQuestion: string, correctAnswer: string): string {
  return `${coreQuestion}\nAnswer: ${correctAnswer}`;
}
