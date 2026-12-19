import { z } from "zod";
import { callJson, checkerModel, checkerProvider, LlmReplyError } from "../../llm/client.js";
import type { MatchContext } from "../writeQuestion.js";
import type { CheckResult } from "./types.js";

// Check 2, correctness: a separate LLM call judges the question from the evidence lines alone.
// It never sees our answerIndex (so it cannot just agree with it) and never sees the fact
// statement (the fact itself may be false: see eval/golden-real-errors.json).
//
// Structured verdict (v3): the model does NOT give a pass/fail. It reports two separate
// judgements, and CODE decides:
//   premiseTrue     - is everything the question states or assumes true per the evidence?
//   correctOptions  - every option the evidence proves correct (fully correct, not "best available")
// Accept only if premiseTrue && correctOptions is exactly [our answerIndex].
// Why: with a single verdict the model often wrote the right working ("X is not among the options")
// and then picked the best available option anyway. Separate fields remove that escape.
//
// NOT batched: one question per call. Measured in Phase 3b: with 5 questions per call the checker
// passed a planted error (planted-8) by citing numbers from another item's evidence in the same
// call. Verification must be isolated, so only question WRITING is batched.
//
// Trusted context: the match header (teams, tournament, venue, date) and the per-team player lists
// come from the scorecard, not from the writer. The checker may use them to confirm those details,
// but every other claim must be proven by the evidence lines.

export type CorrectnessInput = {
  id: string;
  question: string;
  options: string[];
  answerIndex: number;
  evidence: string[]; // the fact's sourceSnippets
};

// `reasoning` comes first on purpose: the model writes its working before it commits.
const CheckReply = z.object({
  reasoning: z.string(),
  premiseTrue: z.boolean(),
  correctOptions: z.array(z.number().int().min(0).max(3)),
});
export type CheckReply = z.infer<typeof CheckReply>;

const SYSTEM = `You check one cricket trivia question. You reply only with JSON.

You get trusted match context, evidence lines from a scorecard, a question and four numbered options (0-3).
The trusted match context (teams, tournament, venue, date, and which players batted and bowled for each team) is true.
Use it only to confirm those details; every other claim in the question must be proven by the evidence lines.
Report three things:

1. "reasoning": your short working, citing the lines you used.
   For ranking questions (best figures, top scorer, best/worst economy or strike rate, most sixes, "shared" anything),
   first write the full ranking of every player in the evidence with the numbers that decide it, then apply the tie-break.

2. "premiseTrue": true only if EVERYTHING the question states or assumes is true according to the evidence and the trusted match context.
   Examples of a false premise: the question says a player took 3 wickets but the evidence shows 1;
   says players "shared" figures that are not exactly equal; calls a player the top scorer of a team he is not top scorer of.
   If the question states nothing beyond what it asks, premiseTrue is true.

3. "correctOptions": the indexes of EVERY option that the evidence proves is a fully correct answer to the question as asked.
   - An option is correct only if it is right, not merely the best of the four. If the true answer is not among the options, return [].
   - If two or more options are correct, list them all.
   - If the evidence lines are not enough to prove an option correct (for example, a "top scorer of the match" question
     where the lines do not cover every batter), do not list it. The player lists show who batted or bowled, not their numbers.

Cricket conventions:
- "Best bowling figures" = most wickets; ties are broken by fewest runs conceded. Example: 2/40 is better than 2/44,
  so bowlers with the same wickets but different runs did NOT share the best figures.
- Overs use cricket notation: 8.3 overs = 8 overs and 3 balls.
- "c A b B" = caught by A off bowler B; "lbw b B" = leg before wicket to B; "b B" = bowled by B; "retd out" = retired out.
- A batter who is "not out" was not dismissed. Players with no BAT line did not bat.
- Only apply a minimum (balls faced, overs bowled) if the question states it.
- "RANK" lines are computed from the full scorecard and are ground truth for the ranking they state (including TIE).

Reply as: {"reasoning": "...", "premiseTrue": true | false, "correctOptions": [<indexes>]}`;

export type CheckOutcome = (CheckResult & { reply: CheckReply }) | { unusable: string };

/** One question, one LLM call. An unusable reply (bad JSON / schema) is returned, not thrown;
 *  an API failure (LlmApiError) is thrown so the caller can stop. */
export async function checkCorrectness(q: CorrectnessInput, ctx: MatchContext): Promise<CheckOutcome> {
  const options = q.options.map((o, j) => `${j}. ${o}`).join("\n");
  try {
    const reply = await callJson({
      label: `checkCorrectness:${q.id}`,
      system: SYSTEM,
      user: `Trusted match context:\nMatch: ${ctx.header}\n${ctx.players}\n\nEvidence lines:\n${q.evidence.join("\n")}\n\nQuestion: ${q.question}\n\nOptions:\n${options}`,
      schema: CheckReply,
      temperature: 0,
      model: checkerModel(),
      provider: checkerProvider(),
    });
    return decide(q, reply);
  } catch (err) {
    if (err instanceof LlmReplyError) return { unusable: err.message };
    throw err;
  }
}

/** Check many questions, strictly one per call, in order. */
export async function checkAll(qs: CorrectnessInput[], ctx: MatchContext): Promise<CheckOutcome[]> {
  const out: CheckOutcome[] = [];
  for (const q of qs) out.push(await checkCorrectness(q, ctx));
  return out;
}

/** The accept rule. Code decides, in this order (unchanged from the single-question checker). */
function decide(q: CorrectnessInput, reply: CheckReply): CheckResult & { reply: CheckReply } {
  const correct = [...new Set(reply.correctOptions)].sort();
  const summary = `premiseTrue=${reply.premiseTrue} correctOptions=[${correct.join(",")}] key=${q.answerIndex}. ${reply.reasoning}`;

  if (!reply.premiseTrue) return { ok: false, reason: "ambiguous", explanation: `false premise. ${summary}`, reply };
  if (correct.length === 0) return { ok: false, reason: "ambiguous", explanation: `no option proven correct. ${summary}`, reply };
  if (correct.length > 1) return { ok: false, reason: "ambiguous", explanation: `more than one correct option. ${summary}`, reply };
  if (correct[0] !== q.answerIndex) {
    return { ok: false, reason: "wrong_answer", explanation: `checker found option ${correct[0]} ("${q.options[correct[0]!]}") correct, key says ${q.answerIndex}. ${summary}`, reply };
  }
  return { ok: true, note: reply.reasoning, reply };
}
