import type { Scorecard } from "./scorecard.js";

// Rankings computed in code from the parsed scorecard, emitted as "RANK ..." text lines.
// Why: every wrong fact and every wrong stored question so far was a ranking the LLM got wrong
// (tie-breaks, "shared", "top scorer of both teams"). Code ranks exactly; the LLM only phrases.
//
// Rules:
// - top scorer: most runs.
// - best bowling figures: most wickets, then fewest runs conceded.
// - economy: runs per over over legal balls (bowlers with >= 3 overs). Compared exactly from runs and balls,
//   not from the rounded economy the API shows; the line still shows the API's figure.
// - strike rate: 100 * runs / balls (batters with >= 10 balls). Same exact comparison.
// - most sixes: skipped if nobody hit a six.
// - Ties: if the deciding numbers are exactly equal, the line says TIE and names everyone tied.

const MIN_OVERS_BALLS = 3 * 6;
const MIN_BALLS_FACED = 10;

type Bat = { team: string; name: string; runs: number; balls: number; sixes: number; sr: number };
type Bowl = { team: string; name: string; runs: number; balls: number; wickets: number; eco: number };

export function rankingLines(sc: Scorecard, canonicalTeam: (raw: string) => string): string[] {
  const bats: Bat[] = [];
  const bowls: Bowl[] = [];
  for (const inn of sc.scorecard) {
    const batting = canonicalTeam(inn.inning.replace(/\s+Inning\s+\d+$/i, ""));
    const bowling = sc.teams.find((t) => t !== batting) ?? "unknown";
    for (const b of inn.batting) bats.push({ team: batting, name: b.batsman.name, runs: b.r, balls: b.b, sixes: b["6s"], sr: b.sr });
    for (const w of inn.bowling) bowls.push({ team: bowling, name: w.bowler.name, runs: w.r, balls: oversToBalls(w.o), wickets: w.w, eco: w.eco });
  }

  const lines: string[] = [];
  const byTeam = <T extends { team: string }>(rows: T[], team: string) => rows.filter((r) => r.team === team);

  // Top scorer: per team, then match.
  const topScorer = (rows: Bat[]) => leaders(rows, (a, b) => b.runs - a.runs);
  for (const team of sc.teams) lines.push(line(`top scorer for ${team}`, topScorer(byTeam(bats, team)), (b) => `${b.runs} runs`, false));
  lines.push(line("top scorer of the match", topScorer(bats), (b) => `${b.runs} runs`, true));

  // Best bowling figures: most wickets, then fewest runs. Per team, then match.
  const bestFigures = (rows: Bowl[]) => leaders(rows, (a, b) => b.wickets - a.wickets || a.runs - b.runs);
  const figures = (w: Bowl) => `${w.wickets} ${w.wickets === 1 ? "wicket" : "wickets"} for ${w.runs} runs`;
  for (const team of sc.teams) lines.push(line(`best bowling figures for ${team}`, bestFigures(byTeam(bowls, team)), figures, false));
  lines.push(line("best bowling figures of the match", bestFigures(bowls), figures, true));

  // Economy (>= 3 overs). Compare runs/balls exactly by cross-multiplying.
  const qualifiedBowlers = bowls.filter((w) => w.balls >= MIN_OVERS_BALLS);
  const eco = (w: Bowl) => `economy ${w.eco}`;
  lines.push(line("best economy of the match (bowlers with at least 3 overs)", leaders(qualifiedBowlers, (a, b) => a.runs * b.balls - b.runs * a.balls), eco, true));
  lines.push(line("worst economy of the match (bowlers with at least 3 overs)", leaders(qualifiedBowlers, (a, b) => b.runs * a.balls - a.runs * b.balls), eco, true));

  // Strike rate (>= 10 balls). Same exact comparison.
  const qualifiedBatters = bats.filter((b) => b.balls >= MIN_BALLS_FACED);
  const sr = (b: Bat) => `strike rate ${b.sr}`;
  lines.push(line("highest strike rate of the match (batters with at least 10 balls)", leaders(qualifiedBatters, (a, b) => b.runs * a.balls - a.runs * b.balls), sr, true));
  lines.push(line("lowest strike rate of the match (batters with at least 10 balls)", leaders(qualifiedBatters, (a, b) => a.runs * b.balls - b.runs * a.balls), sr, true));

  // Most sixes.
  const sixers = leaders(bats.filter((b) => b.sixes > 0), (a, b) => b.sixes - a.sixes);
  if (sixers.length > 0) lines.push(line("most sixes in the match", sixers, (b) => `${b.sixes} ${b.sixes === 1 ? "six" : "sixes"}`, true));

  return lines.filter((l) => l.length > 0);
}

/** All rows that rank first under `compare` (negative = a ranks above b). More than one = a tie. */
function leaders<T>(rows: T[], compare: (a: T, b: T) => number): T[] {
  if (rows.length === 0) return [];
  const sorted = [...rows].sort(compare);
  return sorted.filter((r) => compare(r, sorted[0]!) === 0);
}

function line<T extends { name: string; team: string }>(what: string, top: T[], value: (t: T) => string, showTeam: boolean): string {
  if (top.length === 0) return "";
  const who = (t: T) => (showTeam ? `${t.name} (${t.team})` : t.name);
  if (top.length === 1) return `RANK ${what}: ${who(top[0]!)}, ${value(top[0]!)}`;
  return `RANK ${what}: TIE between ${top.map(who).join(" and ")}, ${value(top[0]!)} each`;
}

/** Cricket overs notation: 8.3 = 8 overs + 3 balls = 51 balls. */
export function oversToBalls(overs: number): number {
  const whole = Math.floor(overs);
  return whole * 6 + Math.round((overs - whole) * 10);
}
