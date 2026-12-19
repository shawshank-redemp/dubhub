import type { Roster } from "../../ingest/scorecard.js";
import type { Question } from "../../schemas.js";
import type { AnswerRole } from "../writeQuestion.js";
import type { CheckResult } from "./types.js";

// Option quality (code only, free, runs before the LLM checker).
// Wrong options must fit the question's role: a bowling question offers only players who bowled,
// a batting question only players who batted. The writer declares the role; code checks every
// option (including the correct one) against the scorecard's real lists.

export type Pools = { batted: Set<string>; bowled: Set<string>; players: Set<string>; teams: string[] };

export function poolsFrom(roster: Roster): Pools {
  const batted = new Set<string>(), bowled = new Set<string>();
  for (const r of roster.values()) {
    r.batted.forEach((n) => batted.add(n));
    r.bowled.forEach((n) => bowled.add(n));
  }
  return { batted, bowled, players: new Set([...batted, ...bowled]), teams: [...roster.keys()] };
}

/**
 * A question with only two real answers (toss winner, match winner, bat or bowl) is not a fair MCQ:
 * two of its four options would be filler. These go to Lifeline instead.
 */
export function isTwoWay(q: Question, role: AnswerRole, pools: Pools): boolean {
  const answer = norm(q.options[q.answerIndex]!);
  return role === "team" || pools.teams.some((t) => norm(t) === answer) || answer === "bat" || answer === "bowl";
}

export function checkOptions(q: Question, role: AnswerRole, pools: Pools): CheckResult {
  const pool = role === "batter" ? pools.batted : role === "bowler" ? pools.bowled : role === "fielder" ? pools.players : null;
  const answerIsPlayer = pools.players.has(q.options[q.answerIndex]!.trim());

  if (!pool) {
    // A player answer must declare a player role, or the options cannot be checked.
    if (answerIsPlayer) return fail(`answer "${q.options[q.answerIndex]}" is a player but answerRole is "${role}"`);
    return { ok: true };
  }
  const misfits = q.options.filter((o) => !pool.has(o.trim()));
  if (misfits.length > 0) {
    const label = role === "batter" ? "did not bat" : role === "bowler" ? "did not bowl" : "is not a player in this match";
    return fail(`${role} question, but ${misfits.map((m) => `"${m}"`).join(", ")} ${label}`);
  }
  return { ok: true };
}

function fail(explanation: string): CheckResult {
  return { ok: false, reason: "bad_options", explanation };
}
const norm = (s: string) => s.trim().toLowerCase();
