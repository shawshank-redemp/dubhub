import { z } from "zod";
import { callJson, difficultyModel } from "../llm/client.js";
import type { Difficulty } from "../schemas.js";

// Predicted difficulty for a brand-new item, before anyone has played it.
// Asking models to answer from memory does not work here: no model has seen a match from this week.
// Instead we combine three things a person could check:
//   fame          (LLM, 1-5)  how well casual Indian fans know the players involved
//   questionType  (LLM)       result-level < specific stat < dismissal detail
//   prominence    (code)      IPL / men's internationals > women's internationals > associate > domestic
//
//   score = 0.5 * (5 - fame) / 4  +  0.3 * typeValue  +  0.2 * (1 - prominence)        (0 = easy, 1 = hard)
//
// The weights are a starting guess, stored with every item so they can be refit against real
// answer rates from the `answers` table once people have played.

export const WEIGHTS = { fame: 0.5, questionType: 0.3, prominence: 0.2 } as const;
const TYPE_VALUE = { result_level: 0, specific_stat: 0.5, dismissal_detail: 1 } as const;

const FULL_MEMBERS = ["India", "Australia", "England", "South Africa", "New Zealand", "Pakistan", "Sri Lanka", "West Indies", "Bangladesh", "Afghanistan", "Zimbabwe", "Ireland"];

/** Prominence from the match name alone (code, no LLM). */
export function prominenceOf(matchName: string): { tier: string; value: number } {
  const teams = matchName.split(",")[0]!.split(/\s+vs\s+/i).map((t) => t.trim());
  const international = /\b(Test|ODI|T20I)\b/.test(matchName);
  if (/Indian Premier League|\bIPL\b/i.test(matchName)) return { tier: "ipl", value: 1 };
  if (/\bU19\b|Under-19/i.test(matchName)) return { tier: "youth", value: 0.3 };
  if (international && /Women/i.test(matchName)) return { tier: "women_international", value: 0.7 };
  if (international && teams.every((t) => FULL_MEMBERS.includes(t))) return { tier: "men_international", value: 1 };
  if (international) return { tier: "associate_international", value: 0.4 };
  if (/League|Bash|SA20|ILT20/i.test(matchName)) return { tier: "franchise_t20", value: 0.6 };
  return { tier: "domestic", value: 0.3 };
}

const Rating = z.object({
  reason: z.string(),
  fame: z.number().int().min(1).max(5),
  questionType: z.enum(["result_level", "specific_stat", "dismissal_detail"]),
});

const SYSTEM = `You rate cricket trivia items for a trivia app whose players are casual cricket fans in India. You reply only with JSON.

Rate two things:
1. "fame" (1-5): how well a casual Indian cricket fan knows the player(s) this item is about (for a team-only item, the teams).
   5 = household name in India; 4 = regular India or big IPL star; 3 = known to people who follow cricket regularly;
   2 = niche (domestic, associate or lesser-known international player); 1 = almost unknown.
   Judge the person's general fame, not whether they would know this specific match.
2. "questionType":
   "result_level"     = the match outcome or its headline (who won, the margin, the toss, the standout centurion or top scorer);
   "specific_stat"    = a particular number or ranking (exact runs, wickets, economy, strike rate, sixes, figures);
   "dismissal_detail" = how or by whom someone got out, or who took a catch.

Reply as: {"reason": "<one short sentence>", "fame": 1-5, "questionType": "..."}`;

export async function rateDifficulty(itemId: string, matchName: string, itemText: string): Promise<Difficulty> {
  const r = await callJson({
    label: `difficulty:${itemId}`,
    system: SYSTEM,
    user: `Match: ${matchName}\n\nItem:\n${itemText}`,
    schema: Rating,
    temperature: 0,
    model: difficultyModel(),
  });
  const p = prominenceOf(matchName);
  const score =
    WEIGHTS.fame * ((5 - r.fame) / 4) + WEIGHTS.questionType * TYPE_VALUE[r.questionType] + WEIGHTS.prominence * (1 - p.value);
  return {
    score: Math.round(score * 100) / 100,
    fame: r.fame,
    questionType: r.questionType,
    prominence: p.value,
    prominenceTier: p.tier,
    weights: { ...WEIGHTS },
    reason: r.reason,
  };
}
