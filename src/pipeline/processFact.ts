import { insertQuestion, insertRejected, type Db } from "../db.js";
import { embed, LlmApiError } from "../llm/client.js";
import type { Fact, Question, RejectReason } from "../schemas.js";
import { checkCorrectness } from "./checks/correctness.js";
import { checkDuplicate, embeddingText, type Nearest, type Stored } from "./checks/duplicate.js";
import { checkFormat } from "./checks/format.js";
import { writeQuestion, type MatchContext } from "./writeQuestion.js";

// One fact -> at most one stored question.
//   write -> check 1 format (code) -> check 2 correctness (LLM) -> check 3 duplicate (embeddings) -> store
// A failed attempt is logged to `rejected` and retried once from the same fact.
// Duplicates are not retried: the same fact would give the same question again.

const MAX_ATTEMPTS = 2;

export type Attempt = {
  attempt: number;
  question?: Question;
  outcome: "accepted" | RejectReason;
  explanation?: string;
  nearest?: Nearest; // set when the duplicate check ran
};
export type FactOutcome = { fact: Fact; accepted?: Question; attempts: Attempt[] };

export async function processFact(fact: Fact, ctx: MatchContext, db: Db, stored: Stored[], runId: string): Promise<FactOutcome> {
  const attempts: Attempt[] = [];

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const result = await tryOnce(fact, ctx, stored, attempt);
    attempts.push(result.log);

    if (result.log.outcome === "accepted" && result.question && result.embedding) {
      insertQuestion(db, { q: result.question, coreQuestion: result.coreQuestion!, fact, runId, attempt, checkerNote: result.checkerNote ?? "", embedding: result.embedding });
      stored.push({ id: result.question.id, question: result.coreQuestion!, embedding: result.embedding });
      return { fact, accepted: result.question, attempts };
    }

    const reason = result.log.outcome as RejectReason;
    const final = reason === "duplicate" || attempt === MAX_ATTEMPTS;
    insertRejected(db, {
      q: result.log.question ?? null,
      questionId: `${fact.id}-q${attempt}`,
      fact, runId, attempt, final, reason,
      explanation: result.log.explanation ?? "",
    });
    if (final) break;
  }
  return { fact, attempts };
}

type TryResult = { log: Attempt; question?: Question; coreQuestion?: string; embedding?: Float32Array; checkerNote?: string };

async function tryOnce(fact: Fact, ctx: MatchContext, stored: Stored[], attempt: number): Promise<TryResult> {
  // Write. A reply that fails the Question schema (e.g. 3 options) counts as bad_format.
  let q: Question;
  let coreQuestion: string;
  try {
    ({ question: q, coreQuestion } = await writeQuestion(fact, ctx, attempt));
  } catch (err) {
    if (err instanceof LlmApiError) throw err; // API down or out of quota: stop, don't record a verdict
    return { log: { attempt, outcome: "bad_format", explanation: (err as Error).message } };
  }

  // Check 1: format (free).
  const format = checkFormat(q);
  if (!format.ok) return { log: { attempt, question: q, outcome: format.reason, explanation: format.explanation } };

  // Check 2: correctness (LLM, sees evidence + question + options, not our answer).
  let correct;
  try {
    correct = await checkCorrectness({ ...q, evidence: fact.sourceSnippets });
  } catch (err) {
    if (err instanceof LlmApiError) throw err; // API failure is not a verdict: stop the run
    // The checker answered with something unusable: we cannot confirm the answer, so it does not pass.
    return { log: { attempt, question: q, outcome: "ambiguous", explanation: `checker failed: ${(err as Error).message}` } };
  }
  if (!correct.ok) return { log: { attempt, question: q, outcome: correct.reason, explanation: correct.explanation } };

  // Check 3: duplicate (embeddings vs every stored question).
  const [vector] = await embed([embeddingText(coreQuestion, q.options[q.answerIndex]!)]);
  const embedding = Float32Array.from(vector!);
  const dup = checkDuplicate(embedding, stored);
  if (!dup.ok) {
    return { log: { attempt, question: q, outcome: dup.reason, explanation: dup.explanation, nearest: dup.nearest } };
  }

  return { log: { attempt, question: q, outcome: "accepted", nearest: dup.nearest }, question: q, coreQuestion, embedding, checkerNote: correct.note };
}
