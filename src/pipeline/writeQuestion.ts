import { z } from "zod";
import { callJson, LlmReplyError } from "../llm/client.js";
import { Question, type Fact } from "../schemas.js";

// One fact -> one multiple-choice question.
// The LLM returns the correct answer and three wrong ones as text; code shuffles
// them and computes answerIndex. LLMs tend to put the right answer in the same
// slot (often first), and a feed where "A is usually right" is broken. A shuffle
// in code makes the position random and the index right by construction.
//
// Batched: up to BATCH_SIZE facts per call. The match header and player lists are sent once per
// batch instead of once per fact. Each question in the reply is validated on its own, so one bad
// item does not spoil the other four; a missing or invalid one counts as a failed write for its fact.

// WRITE_BATCH_SIZE=1 reproduces the original one-question-per-call writer (used only to measure cost).
export const BATCH_SIZE = Number(process.env.WRITE_BATCH_SIZE ?? 5);

const WriteReply = z.object({
  question: z.string().min(1),
  coreQuestion: z.string().min(1),
  answerRole: z.enum(["batter", "bowler", "fielder", "team", "number", "other"]),
  correctAnswer: z.string().min(1),
  wrongAnswers: z.array(z.string().min(1)).length(3),
});

export type MatchContext = {
  header: string; // "Jammu and Kashmir vs Mumbai, Group B, Vijay Hazare Trophy ..., venue, date"
  players: string; // one line per team, from playersByTeam()
};

const SYSTEM = `You write multiple-choice cricket trivia questions. You get one or more facts, each with an id; write exactly one question per fact. You reply only with JSON.

Rules (for each question):
- The question must be answerable from its own fact alone, and the correct answer must match that fact exactly.
- The question must stand on its own in a trivia feed: name the match (both teams and the tournament) in the question.
- Do not reveal the answer in the question.
- Wrong answers must be plausible and the same kind of thing as the correct answer:
  - a player -> other players from the same match who fit the SAME ROLE, from the lists given:
    a batting question (runs, top scorer, strike rate, sixes, not out, who got out) -> only players who batted;
    a bowling question (wickets, figures, economy, maidens, who dismissed someone) -> only players who bowled;
    prefer players from the same team as the correct answer,
  - a number -> nearby numbers of the same kind,
  - a team -> the other team or a short phrase of the same form.
- Wrong answers must be clearly wrong according to the fact. All four answers must be different.
- No "all of the above" or "none of the above". Keep answers short (a name, a number, or a few words).
- coreQuestion: the same question with the match context removed (no tournament, venue, date, or "in the match between A and B"). Team names stay only where they are part of what is asked. Example: "Who was the top scorer for Mumbai?"

- answerRole: what the correct answer is: "batter", "bowler", "fielder" (a catcher), "team", "number" or "other".

Reply as: {"questions": [{"id": "<fact id>", "question": "...", "coreQuestion": "...", "answerRole": "...", "correctAnswer": "...", "wrongAnswers": ["...", "...", "..."]}, ...]}
with exactly one question per fact, in the same order.`;

/** The question, plus its match-free core used by the duplicate check. */
export type AnswerRole = z.infer<typeof WriteReply>["answerRole"];
export type Written = { question: Question; coreQuestion: string; answerRole: AnswerRole };

const BatchReply = z.object({ questions: z.array(z.unknown()) });
const ItemReply = WriteReply.extend({ id: z.string() });

/** One fact (a batch of one). Throws LlmReplyError if the reply has no usable question. */
export async function writeQuestion(fact: Fact, ctx: MatchContext, attempt = 1): Promise<Written> {
  const out = (await writeQuestions([fact], ctx, attempt))[0]!;
  if ("error" in out) throw new LlmReplyError(out.error);
  return out;
}

/** Write one question per fact, BATCH_SIZE facts per LLM call. One result per fact, in order. */
export async function writeQuestions(facts: Fact[], ctx: MatchContext, attempt = 1): Promise<(Written | { error: string })[]> {
  const out: (Written | { error: string })[] = [];
  for (let i = 0; i < facts.length; i += BATCH_SIZE) out.push(...(await writeChunk(facts.slice(i, i + BATCH_SIZE), ctx, attempt)));
  return out;
}

async function writeChunk(facts: Fact[], ctx: MatchContext, attempt: number): Promise<(Written | { error: string })[]> {
  const list = facts.map((f, i) => `### Fact f${i + 1}\n${f.statement}\nEvidence lines:\n${f.sourceSnippets.join("\n")}`).join("\n\n");
  const reply = await callJson({
    label: `writeQuestion:${facts.length === 1 ? facts[0]!.id : `${facts[0]!.id}+${facts.length - 1}`}-q${attempt}`,
    system: SYSTEM,
    user: `Match: ${ctx.header}\n\nPlayers in this match (by role):\n${ctx.players}\n\n${list}`,
    schema: BatchReply,
    temperature: 0.7,
  });

  const byId = new Map<string, z.infer<typeof ItemReply>>();
  const problems: string[] = [];
  for (const q of reply.questions) {
    const p = ItemReply.safeParse(q);
    if (p.success) byId.set(p.data.id, p.data);
    else problems.push(p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }
  return facts.map((fact, i) => {
    const r = byId.get(`f${i + 1}`);
    if (!r) return { error: `writer reply had no valid question for f${i + 1}${problems.length ? ` (schema: ${problems.join(" | ")})` : ""}` };
    const options = shuffle([r.correctAnswer, ...r.wrongAnswers]);
    const parsed = Question.safeParse({
      id: `${fact.id}-q${attempt}`, factId: fact.id, category: "cricket", question: r.question, options, answerIndex: options.indexOf(r.correctAnswer),
    });
    if (!parsed.success) return { error: `question failed schema: ${parsed.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ")}` };
    return { question: parsed.data, coreQuestion: r.coreQuestion, answerRole: r.answerRole };
  });
}

// Fisher-Yates shuffle (unbiased). Returns a new array.
function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}
