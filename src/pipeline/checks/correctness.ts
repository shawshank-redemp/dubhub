import { z } from "zod";
import { callJson, checkerModel } from "../../llm/client.js";
import type { CheckResult } from "./types.js";

// Check 2, correctness: a separate LLM call answers the question from the evidence
// lines alone. It never sees our answerIndex (so it cannot just agree with it) and
// never sees the fact statement (the fact itself may be false: see eval/golden-real-errors.json).
// We keep the question only if its independent answer matches ours.

export type CorrectnessInput = {
  id: string;
  question: string;
  options: string[];
  answerIndex: number;
  evidence: string[]; // the fact's sourceSnippets
};

// `reason` comes first on purpose: the model writes its working before it commits to an answer.
const CheckReply = z.object({
  reason: z.string(),
  verdict: z.enum(["answer", "ambiguous"]),
  answerIndex: z.number().int().min(0).max(3).nullable(),
});
export type CheckReply = z.infer<typeof CheckReply>;

const SYSTEM = `You check cricket trivia questions. You reply only with JSON.

You get evidence lines from a scorecard, a question and four numbered options (0-3).
Using ONLY the evidence lines, decide which option is correct.

Reply verdict "ambiguous" (answerIndex null) if ANY of these is true:
- no option is correct;
- more than one option is correct;
- the question states or assumes something the evidence contradicts (a false premise);
- the evidence lines are not enough to be sure (for example, a "top scorer of the match" question where the lines do not cover every batter).
Otherwise reply verdict "answer" with the index of the single correct option.

Ranking questions (best figures, top scorer, best/worst economy or strike rate, most sixes, "shared" anything):
in "reason", FIRST write the full ranking of every player in the evidence lines with the numbers that decide it,
THEN apply the tie-break, THEN choose. Players are only tied if every deciding number is equal.

Cricket conventions:
- "Best bowling figures" = most wickets; ties are broken by fewest runs conceded. Example: 2/40 is better than 2/44,
  so bowlers with the same wickets but different runs did NOT share the best figures.
- Overs use cricket notation: 8.3 overs = 8 overs and 3 balls.
- "c A b B" = caught by A off bowler B; "lbw b B" = leg before wicket to B; "b B" = bowled by B; "retd out" = retired out.
- A batter who is "not out" was not dismissed. Players with no BAT line did not bat.
- Only apply a minimum (balls faced, overs bowled) if the question states it.

Reply as: {"reason": "<short working, citing the lines you used>", "verdict": "answer" | "ambiguous", "answerIndex": 0-3 or null}`;

export async function checkCorrectness(q: CorrectnessInput): Promise<CheckResult & { reply: CheckReply }> {
  const options = q.options.map((o, i) => `${i}. ${o}`).join("\n");
  const reply = await callJson({
    label: `checkCorrectness:${q.id}`,
    system: SYSTEM,
    user: `Evidence lines:\n${q.evidence.join("\n")}\n\nQuestion: ${q.question}\n\nOptions:\n${options}`,
    schema: CheckReply,
    temperature: 0,
    model: checkerModel(),
  });

  if (reply.verdict === "ambiguous" || reply.answerIndex === null) {
    return { ok: false, reason: "ambiguous", explanation: reply.reason, reply };
  }
  if (reply.answerIndex !== q.answerIndex) {
    return {
      ok: false,
      reason: "wrong_answer",
      explanation: `checker picked ${reply.answerIndex} ("${q.options[reply.answerIndex]}"), key says ${q.answerIndex} ("${q.options[q.answerIndex]}"). ${reply.reason}`,
      reply,
    };
  }
  return { ok: true, note: reply.reason, reply };
}
