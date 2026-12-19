import { z } from "zod";

// The core data shapes for the pipeline. Every LLM output and every stored row
// is validated against one of these, so a bad shape fails where it starts.

/**
 * One small, checkable claim taken from a scorecard.
 * `sourceSnippets` holds every scorecard line needed to prove the claim, quoted exactly.
 * A simple fact ("X scored 87") needs one line; a comparison ("X was the top scorer")
 * needs every line it is compared against. Code checks each snippet is in the scorecard text.
 */
export const Fact = z.object({
  id: z.string().min(1), // set by code, e.g. "<matchId>-f3", never by the LLM
  matchId: z.string().min(1),
  statement: z.string().min(1),
  sourceSnippets: z.array(z.string().min(1)).min(1),
});
export type Fact = z.infer<typeof Fact>;

/**
 * One multiple-choice question written from one fact.
 * The correct answer is stored as an index into `options`, never as answer text,
 * so there is exactly one source of truth for which option is right.
 */
export const Question = z.object({
  id: z.string().min(1), // set by code, e.g. "<factId>-q1"
  factId: z.string().min(1),
  category: z.string().min(1), // e.g. "cricket"
  question: z.string().min(1),
  options: z.array(z.string().min(1)).length(4),
  answerIndex: z.number().int().min(0).max(3),
});
export type Question = z.infer<typeof Question>;

/** Why a question was rejected. Used from Phase 3 (checks) onward; nothing is dropped silently. */
// bad_options (Phase 3): a wrong option does not fit the question's role (e.g. a non-bowler in a bowling question).
export const RejectReason = z.enum(["bad_format", "bad_options", "wrong_answer", "ambiguous", "duplicate"]);
export type RejectReason = z.infer<typeof RejectReason>;

// ---------- Phase 3: serving formats ----------
// Every item records the factIds it was built from; only verified facts are used
// (a verified fact passed the snippet check AND its question passed the correctness check).

/** How hard an item is, with every part stored so the number can be explained. */
export const Difficulty = z.object({
  score: z.number().min(0).max(1),
  fame: z.number().int().min(1).max(5), // LLM: how well casual Indian fans know the players involved
  questionType: z.enum(["result_level", "specific_stat", "dismissal_detail"]), // LLM
  prominence: z.number().min(0).max(1), // code: from the match name (international/IPL ... domestic)
  prominenceTier: z.string(),
  weights: z.object({ fame: z.number(), questionType: z.number(), prominence: z.number() }),
  reason: z.string(), // the LLM's one-line justification for fame and type
});
export type Difficulty = z.infer<typeof Difficulty>;

export const PairIt = z.object({
  title: z.string().min(1), // "Match the <match> performances"
  pairs: z
    .array(z.object({ player: z.string().min(1), stat: z.string().min(1), factId: z.string().min(1) }))
    .length(4),
});
export type PairIt = z.infer<typeof PairIt>;

export const Lifeline = z.object({
  answer: z.string().min(1), // always a player: a team has only 2 possible answers in a match
  answerKind: z.literal("player"),
  clue: z.string().min(1), // never contains the answer
  factId: z.string().min(1),
});
export type Lifeline = z.infer<typeof Lifeline>;

export const ItemType = z.enum(["mcq", "pairit", "lifeline"]);
export type ItemType = z.infer<typeof ItemType>;
