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
export const RejectReason = z.enum(["bad_format", "wrong_answer", "ambiguous", "duplicate"]);
export type RejectReason = z.infer<typeof RejectReason>;
