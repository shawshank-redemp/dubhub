import { z } from "zod";
import { callJson } from "../llm/client.js";
import { Question, type Fact } from "../schemas.js";

// One fact -> one multiple-choice question.
// The LLM returns the correct answer and three wrong ones as text; code shuffles
// them and computes answerIndex. LLMs tend to put the right answer in the same
// slot (often first), and a feed where "A is usually right" is broken. A shuffle
// in code makes the position random and the index right by construction.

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

const SYSTEM = `You write one multiple-choice cricket trivia question from one fact. You reply only with JSON.

Rules:
- The question must be answerable from the fact alone, and the correct answer must match the fact exactly.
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

Reply as: {"question": "...", "coreQuestion": "...", "answerRole": "...", "correctAnswer": "...", "wrongAnswers": ["...", "...", "..."]}`;

/** The question, plus its match-free core used by the duplicate check. */
export type AnswerRole = z.infer<typeof WriteReply>["answerRole"];
export type Written = { question: Question; coreQuestion: string; answerRole: AnswerRole };

export async function writeQuestion(fact: Fact, ctx: MatchContext, attempt = 1): Promise<Written> {
  const reply = await callJson({
    label: `writeQuestion:${fact.id}-q${attempt}`,
    system: SYSTEM,
    user: `Match: ${ctx.header}\n\nPlayers in this match (by role):\n${ctx.players}\n\nFact: ${fact.statement}\n\nEvidence lines:\n${fact.sourceSnippets.join("\n")}`,
    schema: WriteReply,
    temperature: 0.7,
  });

  const options = shuffle([reply.correctAnswer, ...reply.wrongAnswers]);
  const question = Question.parse({
    id: `${fact.id}-q${attempt}`,
    factId: fact.id,
    category: "cricket",
    question: reply.question,
    options,
    answerIndex: options.indexOf(reply.correctAnswer),
  });
  return { question, coreQuestion: reply.coreQuestion, answerRole: reply.answerRole };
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
