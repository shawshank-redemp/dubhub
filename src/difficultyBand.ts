// One definition of the Easy / Medium / Hard bands, used by the feed's badge and by the stats page.
// The cut points sit halfway between the demo's level tabs (0.2 / 0.5 / 0.8).

export const BAND_EDGES = { medium: 0.35, hard: 0.65 } as const;
export type Band = "Easy" | "Medium" | "Hard";

/** difficulty = predicted share of players who get it wrong (0-1). */
export function band(difficulty: number): Band {
  return difficulty < BAND_EDGES.medium ? "Easy" : difficulty < BAND_EDGES.hard ? "Medium" : "Hard";
}
