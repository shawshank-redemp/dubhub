import { z } from "zod";
import { rankingLines } from "./rankings.js";

// Zod schema for a cricketdata.org /match_scorecard response, written from a real
// cached response (data/raw/c01bee15-....json), plus a plain function that turns
// it into one text line per row. The LLM reads that text and quotes whole lines
// as evidence; code then checks each quoted line really exists.
//
// Quirks found in real data (see NOTES.md):
// - Not-out / retired batters have no `dismissal`, `bowler` or `catcher`; only `dismissal-text`.
// - `extras` and `totals` are empty objects; innings totals come from `score[]`.
// - Overs are cricket notation: 8.3 = 8 overs 3 balls, not a decimal.
// - `tossWinner` is lowercase ("mumbai"); innings are named per team ("Mumbai Inning 1").
// - Innings names can be lowercase ("india women Inning 1") or list both teams
//   ("South Africa Women,India Women Inning 1"); see inningsSides().

const Player = z.object({ name: z.string() });

const BattingRow = z.object({
  batsman: Player,
  "dismissal-text": z.string(),
  r: z.number(),
  b: z.number(),
  "4s": z.number(),
  "6s": z.number(),
  sr: z.number(),
});

const BowlingRow = z.object({
  bowler: Player,
  o: z.number(),
  m: z.number(),
  r: z.number(),
  w: z.number(),
  nb: z.number(),
  wd: z.number(),
  eco: z.number(),
});

const Innings = z.object({
  inning: z.string(),
  batting: z.array(BattingRow),
  bowling: z.array(BowlingRow),
});

const InningsScore = z.object({ r: z.number(), w: z.number(), o: z.number(), inning: z.string() });

export const Scorecard = z.object({
  id: z.string(),
  name: z.string(),
  matchType: z.string().optional(), // missing in the India vs Sri Lanka and SA Women vs India Women responses
  status: z.string(),
  venue: z.string(),
  date: z.string(),
  teams: z.array(z.string()).length(2),
  tossWinner: z.string().optional(),
  tossChoice: z.string().optional(),
  score: z.array(InningsScore),
  scorecard: z.array(Innings),
});
export type Scorecard = z.infer<typeof Scorecard>;

/** Validate the raw API body. Throws with the exact failing field if the shape changed. */
export function parseScorecard(raw: Record<string, unknown>): Scorecard {
  return Scorecard.parse(raw.data);
}

/** Text the LLM reads. `lines` is the same text split, used for the exact-line snippet check. */
export type ScorecardText = { header: string; text: string; lines: string[] };

export function scorecardToText(sc: Scorecard): ScorecardText {
  const team = (raw: string) => canonicalTeam(raw, sc.teams);
  const header = `${sc.name}, ${sc.venue}, ${sc.date}`;

  const lines: string[] = [`MATCH: ${header}`, `RESULT: ${sc.status}`];
  if (sc.tossWinner && sc.tossChoice) {
    lines.push(`TOSS: ${team(sc.tossWinner)} won the toss and chose to ${sc.tossChoice}`);
  }

  const sides = inningsSides(sc);
  sc.scorecard.forEach((inn, i) => {
    const { batting, bowling } = sides[i]!;
    const total = sc.score.find((s) => s.inning === inn.inning);

    lines.push("", `INNINGS ${i + 1}: ${batting} batting`);
    if (total) lines.push(`TOTAL ${batting}: ${total.r}/${total.w} in ${total.o} overs`);
    for (const b of inn.batting) {
      lines.push(
        `BAT ${batting}: ${b.batsman.name} ${b.r} off ${b.b} balls, ${b["4s"]} fours, ${b["6s"]} sixes, ` +
          `strike rate ${b.sr}, ${b["dismissal-text"]}`,
      );
    }
    for (const w of inn.bowling) {
      lines.push(
        `BOWL ${bowling}: ${w.bowler.name} ${w.o} overs, ${w.m} maidens, ${w.r} runs, ${w.w} wickets, ` +
          `economy ${w.eco}, ${w.wd} wides, ${w.nb} no-balls`,
      );
    }
  });

  // Ground-truth rankings computed in code (see rankings.ts). The LLM quotes these instead of ranking itself.
  lines.push("", "RANKINGS (computed from the full scorecard; ties are marked TIE)", ...rankingLines(sc, sides));

  return { header, text: lines.join("\n"), lines: lines.filter((l) => l.length > 0) };
}

export type Side = { batting: string; bowling: string };

/**
 * Which team batted (and bowled) in each innings, in teams[] spelling.
 * The label is usually "<team> Inning N" in any case, but can list both teams
 * ("South Africa Women,India Women Inning 1"); the first name has been the batting side in
 * every case seen. As a guard, a team that already batted in a 2-innings match cannot bat
 * again, so the other team is used. Fails loudly if nothing matches.
 */
export function inningsSides(sc: Scorecard): Side[] {
  const sides: Side[] = [];
  sc.scorecard.forEach((inn) => {
    const label = inn.inning.replace(/\s+Inning\s+\d+$/i, "");
    const candidates = label.split(",").map((n) => canonicalTeam(n, sc.teams)).filter((n) => sc.teams.includes(n));
    let batting = candidates[0];
    const alreadyBatted = new Set(sides.map((s) => s.batting));
    if (sc.scorecard.length === 2 && batting && alreadyBatted.has(batting)) batting = sc.teams.find((t) => !alreadyBatted.has(t));
    if (!batting) throw new Error(`cannot tell which team batted in innings "${inn.inning}" (teams: ${sc.teams.join(", ")})`);
    sides.push({ batting, bowling: sc.teams.find((t) => t !== batting)! });
  });
  return sides;
}

export type Roster = Map<string, { batted: string[]; bowled: string[] }>;

/** Who batted and who bowled, per team. (Players who did neither are not in the API response.) */
export function roster(sc: Scorecard): Roster {
  const byTeam: Roster = new Map(sc.teams.map((t) => [t, { batted: [] as string[], bowled: [] as string[] }]));
  inningsSides(sc).forEach(({ batting, bowling }, i) => {
    const inn = sc.scorecard[i]!;
    inn.batting.forEach((b) => byTeam.get(batting)!.batted.push(b.batsman.name));
    inn.bowling.forEach((w) => byTeam.get(bowling)!.bowled.push(w.bowler.name));
  });
  return byTeam;
}

/** The roster as text for the question writer: who batted and who bowled, per team. */
export function playersByTeam(sc: Scorecard): string {
  return [...roster(sc)]
    .map(([team, r]) => `${team} batted: ${r.batted.join(", ")}\n${team} bowled: ${r.bowled.join(", ")}`)
    .join("\n");
}

/** Map any spelling ("mumbai", "MUMBAI ") to the teams[] spelling ("Mumbai"). Unknown names pass through. */
function canonicalTeam(raw: string, teams: string[]): string {
  const key = raw.trim().toLowerCase();
  return teams.find((t) => t.toLowerCase() === key) ?? raw.trim();
}
