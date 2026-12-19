import { insertFact, insertQuestion, insertRejected, type Db } from "../db.js";
import { embed, LlmApiError } from "../llm/client.js";
import type { Fact, Question, RejectReason } from "../schemas.js";
import { checkAll } from "./checks/correctness.js";
import { checkDuplicate, embeddingText, type Nearest, type Stored } from "./checks/duplicate.js";
import { checkFormat } from "./checks/format.js";
import { checkOptions, isTwoWay, type Pools } from "./checks/options.js";
import { writeQuestions, type MatchContext, type Written } from "./writeQuestion.js";

// Facts -> at most one stored MCQ per fact, and a record of whether each fact is verified.
//
//   write -> 1 format (code) -> 2 options fit the role (code) -> 3 correctness (LLM)
//         -> two-way answer (team, bat/bowl)? -> fact is verified, used for Lifeline only, no MCQ
//         -> 4 duplicate (embeddings) -> store
//
// Batched in rounds: round 1 writes every fact (5 per call), runs the code checks, sends the
// survivors to the checker (5 per call), embeds all candidates in one call and runs the duplicate
// check in order (so a question is compared with those accepted just before it). Round 2 is the one
// retry, for every fact whose attempt failed (except duplicates: the same fact gives the same question).
// The per-question rules are exactly those of the one-at-a-time version.
// "Verified" = the fact's question passed the correctness check at least once. Only verified facts
// are used for Pair It and Lifeline. A fact whose question was a duplicate is still verified.

const MAX_ATTEMPTS = 2;

export type Outcome = "accepted" | "lifeline_only" | RejectReason;
export type Attempt = { attempt: number; question?: Question; outcome: Outcome; explanation?: string; nearest?: Nearest };
export type FactOutcome = { fact: Fact; accepted?: Question; lifelineOnly: boolean; verified: boolean; attempts: Attempt[] };

type Pending = { fact: Fact; written?: Written; checkerNote?: string; log?: Attempt; passedCorrectness?: boolean };

export async function processFacts(facts: Fact[], ctx: MatchContext, pools: Pools, db: Db, stored: Stored[], runId: string): Promise<FactOutcome[]> {
  const state = new Map(facts.map((f) => [f.id, { fact: f, attempts: [] as Attempt[], verified: false, done: undefined as FactOutcome | undefined }]));

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const todo = [...state.values()].filter((s) => !s.done).map((s) => s.fact);
    if (todo.length === 0) break;
    const round = await runRound(todo, ctx, pools, stored, attempt);

    for (const p of round) {
      const s = state.get(p.fact.id)!;
      const log = p.log!;
      s.attempts.push(log);
      if (p.passedCorrectness) s.verified = true;
      if (log.outcome === "accepted") {
        const r = p as Required<Pending> & { embedding: Float32Array };
        await insertQuestion(db, { q: log.question!, coreQuestion: p.written!.coreQuestion, fact: p.fact, runId, attempt, checkerNote: p.checkerNote ?? "", embedding: r.embedding });
        s.done = { fact: p.fact, accepted: log.question, lifelineOnly: false, verified: true, attempts: s.attempts };
      } else if (log.outcome === "lifeline_only") {
        s.done = { fact: p.fact, lifelineOnly: true, verified: true, attempts: s.attempts };
      } else {
        const reason = log.outcome as RejectReason;
        const final = reason === "duplicate" || attempt === MAX_ATTEMPTS;
        await insertRejected(db, { q: log.question ?? null, questionId: `${p.fact.id}-q${attempt}`, fact: p.fact, runId, attempt, final, reason, explanation: log.explanation ?? "" });
        if (final) s.done = { fact: p.fact, lifelineOnly: false, verified: s.verified, attempts: s.attempts };
      }
    }
  }

  const results: FactOutcome[] = [];
  for (const s of state.values()) {
    const last = s.attempts.at(-1)!.outcome;
    await insertFact(db, { fact: s.fact, runId, verified: s.verified, outcome: last === "accepted" ? "mcq" : last === "lifeline_only" ? "lifeline_only" : `rejected:${last}` });
    results.push(s.done!);
  }
  return results;
}

/** One attempt for every given fact. Returns each fact with its attempt log filled in. */
async function runRound(facts: Fact[], ctx: MatchContext, pools: Pools, stored: Stored[], attempt: number): Promise<(Pending & { embedding?: Float32Array })[]> {
  const items: (Pending & { embedding?: Float32Array; twoWay?: boolean })[] = facts.map((fact) => ({ fact }));
  const reject = (p: Pending, outcome: Outcome, explanation: string, question?: Question) => {
    p.log = { attempt, question, outcome, explanation };
    p.passedCorrectness = false;
  };

  // Write (batched). A missing or invalid question counts as bad_format. API errors stop the run.
  const written = await writeQuestions(facts, ctx, attempt);
  items.forEach((p, i) => {
    const w = written[i]!;
    if ("error" in w) return reject(p, "bad_format", w.error);
    p.written = w;
    const q = w.question;
    // 1. Format (code).
    const format = checkFormat(q);
    if (!format.ok) return reject(p, format.reason, format.explanation, q);
    // 2. Options fit the role (code). Two-way questions skip it: they will not be served as MCQ.
    p.twoWay = isTwoWay(q, w.answerRole, pools);
    if (!p.twoWay) {
      const options = checkOptions(q, w.answerRole, pools);
      if (!options.ok) return reject(p, options.reason, options.explanation, q);
    }
  });

  // 3. Correctness (one LLM call per question; sees trusted match context + evidence + question + options, not our answer).
  const toCheck = items.filter((p) => !p.log);
  const verdicts = await checkAll(toCheck.map((p) => ({ ...p.written!.question, evidence: p.fact.sourceSnippets })), ctx);
  toCheck.forEach((p, i) => {
    const v = verdicts[i]!;
    const q = p.written!.question;
    if ("unusable" in v) return reject(p, "ambiguous", `checker reply unusable: ${v.unusable}`, q);
    if (!v.ok) return reject(p, v.reason, v.explanation, q);
    p.passedCorrectness = true;
    p.checkerNote = v.note;
    // Verified. A two-way fact (toss, winner) becomes a Lifeline clue, not an MCQ.
    if (p.twoWay) p.log = { attempt, question: q, outcome: "lifeline_only", explanation: "two-way answer (team / bat or bowl): Lifeline only" };
  });

  // 4. Duplicate: one embedding call for all candidates, then compare in order against the bank.
  const candidates = items.filter((p) => !p.log);
  if (candidates.length) {
    const vectors = await embed(candidates.map((p) => embeddingText(p.written!.coreQuestion, p.written!.question.options[p.written!.question.answerIndex]!)));
    candidates.forEach((p, i) => {
      const q = p.written!.question;
      const embedding = Float32Array.from(vectors[i]!);
      const dup = checkDuplicate(embedding, stored);
      p.log = { attempt, question: q, outcome: dup.ok ? "accepted" : dup.reason, explanation: dup.ok ? undefined : dup.explanation, nearest: dup.nearest };
      if (dup.ok) {
        p.embedding = embedding;
        stored.push({ id: q.id, question: p.written!.coreQuestion, embedding });
      }
    });
  }
  return items;
}

/** Re-exported for callers that only need to know an API failure stops the run. */
export { LlmApiError };
