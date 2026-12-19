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
  matchType: z.string(),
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

  sc.scorecard.forEach((inn, i) => {
    const batting = team(inn.inning.replace(/\s+Inning\s+\d+$/i, ""));
    const bowling = sc.teams.find((t) => t !== batting) ?? "unknown";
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
  lines.push("", "RANKINGS (computed from the full scorecard; ties are marked TIE)", ...rankingLines(sc, team));

  return { header, text: lines.join("\n"), lines: lines.filter((l) => l.length > 0) };
}

/**
 * Players who appear in the scorecard, by team, one line per team.
 * The question writer uses these as realistic wrong options.
 * (Players who neither batted nor bowled are not in the API response.)
 */
export function playersByTeam(sc: Scorecard): string {
  const byTeam = new Map<string, Set<string>>(sc.teams.map((t) => [t, new Set<string>()]));
  for (const inn of sc.scorecard) {
    const batting = canonicalTeam(inn.inning.replace(/\s+Inning\s+\d+$/i, ""), sc.teams);
    const bowling = sc.teams.find((t) => t !== batting);
    inn.batting.forEach((b) => byTeam.get(batting)?.add(b.batsman.name));
    inn.bowling.forEach((w) => bowling && byTeam.get(bowling)?.add(w.bowler.name));
  }
  return [...byTeam].map(([team, names]) => `${team}: ${[...names].join(", ")}`).join("\n");
}

/** Map any spelling ("mumbai", "MUMBAI ") to the teams[] spelling ("Mumbai"). Unknown names pass through. */
function canonicalTeam(raw: string, teams: string[]): string {
  const key = raw.trim().toLowerCase();
  return teams.find((t) => t.toLowerCase() === key) ?? raw.trim();
}
