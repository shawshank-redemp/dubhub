import { insertFact, insertQuestion, insertRejected, type Db } from "../db.js";
import { embed, LlmApiError } from "../llm/client.js";
import type { Fact, Question, RejectReason } from "../schemas.js";
import { checkCorrectness } from "./checks/correctness.js";
import { checkDuplicate, embeddingText, type Nearest, type Stored } from "./checks/duplicate.js";
import { checkFormat } from "./checks/format.js";
import { checkOptions, isTwoWay, type Pools } from "./checks/options.js";
import { writeQuestion, type MatchContext } from "./writeQuestion.js";

// One fact -> at most one stored MCQ, and a record of whether the fact is verified.
//
//   write -> 1 format (code) -> 2 options fit the role (code) -> 3 correctness (LLM)
//         -> two-way answer (team, bat/bowl)? -> fact is verified, used for Lifeline only, no MCQ
//         -> 4 duplicate (embeddings) -> store
//
// Free code checks run before the paid LLM check. A failed attempt is logged to `rejected` and
// retried once from the same fact; duplicates are not retried (the same fact gives the same question).
// "Verified" = the fact's question passed the correctness check at least once. Only verified facts
// are used for Pair It and Lifeline. A fact whose question was a duplicate is still verified.

const MAX_ATTEMPTS = 2;

export type Outcome = "accepted" | "lifeline_only" | RejectReason;
export type Attempt = { attempt: number; question?: Question; outcome: Outcome; explanation?: string; nearest?: Nearest };
export type FactOutcome = { fact: Fact; accepted?: Question; lifelineOnly: boolean; verified: boolean; attempts: Attempt[] };

export async function processFact(fact: Fact, ctx: MatchContext, pools: Pools, db: Db, stored: Stored[], runId: string): Promise<FactOutcome> {
  const attempts: Attempt[] = [];
  let verified = false;
  let result: FactOutcome | undefined;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS && !result; attempt++) {
    const r = await tryOnce(fact, ctx, pools, stored, attempt);
    attempts.push(r.log);
    if (r.passedCorrectness) verified = true;

    if (r.log.outcome === "accepted") {
      insertQuestion(db, { q: r.question!, coreQuestion: r.coreQuestion!, fact, runId, attempt, checkerNote: r.checkerNote ?? "", embedding: r.embedding! });
      stored.push({ id: r.question!.id, question: r.coreQuestion!, embedding: r.embedding! });
      result = { fact, accepted: r.question, lifelineOnly: false, verified: true, attempts };
    } else if (r.log.outcome === "lifeline_only") {
      result = { fact, lifelineOnly: true, verified: true, attempts };
    } else {
      const reason = r.log.outcome as RejectReason;
      const final = reason === "duplicate" || attempt === MAX_ATTEMPTS;
      insertRejected(db, { q: r.log.question ?? null, questionId: `${fact.id}-q${attempt}`, fact, runId, attempt, final, reason, explanation: r.log.explanation ?? "" });
      if (final) result = { fact, lifelineOnly: false, verified, attempts };
    }
  }

  const last = attempts.at(-1)!.outcome;
  insertFact(db, { fact, runId, verified, outcome: last === "accepted" ? "mcq" : last === "lifeline_only" ? "lifeline_only" : `rejected:${last}` });
  return result!;
}

type TryResult = { log: Attempt; passedCorrectness: boolean; question?: Question; coreQuestion?: string; embedding?: Float32Array; checkerNote?: string };

async function tryOnce(fact: Fact, ctx: MatchContext, pools: Pools, stored: Stored[], attempt: number): Promise<TryResult> {
  const reject = (outcome: Outcome, explanation: string, question?: Question): TryResult => ({
    log: { attempt, question, outcome, explanation }, passedCorrectness: false,
  });

  // Write. A reply that fails the Question schema (e.g. 3 options) counts as bad_format.
  let written;
  try {
    written = await writeQuestion(fact, ctx, attempt);
  } catch (err) {
    if (err instanceof LlmApiError) throw err; // API down or out of quota: stop, don't record a verdict
    return reject("bad_format", (err as Error).message);
  }
  const { question: q, coreQuestion, answerRole: role } = written;

  // 1. Format (code).
  const format = checkFormat(q);
  if (!format.ok) return reject(format.reason, format.explanation, q);

  // 2. Options fit the role (code). Two-way questions skip it: they will not be served as MCQ.
  const twoWay = isTwoWay(q, role, pools);
  if (!twoWay) {
    const options = checkOptions(q, role, pools);
    if (!options.ok) return reject(options.reason, options.explanation, q);
  }

  // 3. Correctness (LLM; sees evidence + question + options, not our answer).
  let correct;
  try {
    correct = await checkCorrectness({ ...q, evidence: fact.sourceSnippets });
  } catch (err) {
    if (err instanceof LlmApiError) throw err; // API failure is not a verdict: stop the run
    return reject("ambiguous", `checker reply unusable: ${(err as Error).message}`, q);
  }
  if (!correct.ok) return reject(correct.reason, correct.explanation, q);

  // Verified. A two-way fact (toss, winner) becomes a Lifeline clue, not an MCQ.
  if (twoWay) {
    return { log: { attempt, question: q, outcome: "lifeline_only", explanation: "two-way answer (team / bat or bowl): Lifeline only" }, passedCorrectness: true };
  }

  // 4. Duplicate (embeddings vs stored questions of this match).
  const [vector] = await embed([embeddingText(coreQuestion, q.options[q.answerIndex]!)]);
  const embedding = Float32Array.from(vector!);
  const dup = checkDuplicate(embedding, stored);
  if (!dup.ok) {
    return { log: { attempt, question: q, outcome: dup.reason, explanation: dup.explanation, nearest: dup.nearest }, passedCorrectness: true };
  }

  return { log: { attempt, question: q, outcome: "accepted", nearest: dup.nearest }, passedCorrectness: true, question: q, coreQuestion, embedding, checkerNote: correct.note };
}
