import { factsForMatch, questionsForMatch, type Db, type FactRow, type ItemRow } from "../db.js";
import { roster, type Scorecard } from "../ingest/scorecard.js";
import { Lifeline, PairIt } from "../schemas.js";

// Builds the three served formats for one match, from what the pipeline stored.
// All of this is code: no LLM. (Difficulty is added afterwards, see cli/buildItems.ts.)
//
//   MCQ      : every accepted question.
//   Pair It  : 4 player <-> stat pairs. Stats are parsed by code from a BAT / BOWL line that is the
//              evidence of a VERIFIED fact, and only notable ones (20+ runs, or 1+ wickets): "0* off 0
//              balls" is not a performance. Checks: every pair from a verified fact, 4 different
//              players, 4 different stat values.
//   Lifeline : answer (player or team) + one clue = a verified fact's statement with the answer's
//              name replaced. Only notable facts (a RANK line, 30+ runs, 2+ wickets, or a team fact).
//              Check: the clue must not contain any part of the answer's name.

export type Built = { items: Omit<ItemRow, "difficulty" | "difficulty_parts">[]; dropped: { kind: string; why: string }[] };

export async function buildItemsForMatch(db: Db, sc: Scorecard): Promise<Built> {
  const facts = await factsForMatch(db, sc.id);
  const verified = facts.filter((f) => f.verified);
  const verifiedIds = new Set(verified.map((f) => f.id));
  const players = [...roster(sc).values()].flatMap((r) => [...r.batted, ...r.bowled]);
  const dropped: Built["dropped"] = [];
  const items: Built["items"] = [];
  const matchName = sc.name.split(",").slice(0, 2).join(",").trim(); // "India vs Sri Lanka, 2nd ODI"

  // MCQ. The bank keeps every verified question; the feed only gets notable ones
  // ("who was not out on 0 off 0 balls?" is correct but is not trivia).
  const factById = new Map(verified.map((f) => [f.id, f]));
  for (const q of await questionsForMatch(db, sc.id)) {
    const f = factById.get(q.fact_id);
    if (f && !notable(f)) { dropped.push({ kind: "mcq", why: `${q.id}: not notable (${f.statement})` }); continue; }
    items.push({
      id: `mcq:${q.id}`, type: "mcq", match_id: sc.id, match_name: matchName,
      payload: { question: q.question, options: q.options },
      answer: { answerIndex: q.answer_index },
      explanation: q.fact_statement, fact_ids: [q.fact_id],
    });
  }

  // Pair It
  const pool = pairPool(verified);
  const sets: (typeof pool)[] = [];
  let current: typeof pool = [];
  for (const p of pool) {
    if (current.some((c) => c.player === p.player || c.stat === p.stat)) continue;
    current.push(p);
    if (current.length === 4) { sets.push(current); current = []; }
  }
  const teams = sc.teams.join(" vs ");
  sets.forEach((pairs, i) => {
    const set = { title: `Match the ${teams} performances`, pairs };
    const problem = checkPairIt(set, verifiedIds);
    if (problem) return dropped.push({ kind: "pairit", why: problem });
    PairIt.parse(set);
    items.push({
      id: `pairit:${sc.id}:${i + 1}`, type: "pairit", match_id: sc.id, match_name: matchName,
      payload: { title: set.title, players: shuffle(pairs.map((p) => p.player)), stats: shuffle(pairs.map((p) => p.stat)) },
      answer: { pairs: pairs.map(({ player, stat }) => ({ player, stat })) },
      explanation: pairs.map((p) => `${p.player}: ${p.stat}`).join(" · "),
      fact_ids: pairs.map((p) => p.factId),
    });
  });
  if (current.length > 0) dropped.push({ kind: "pairit", why: `${current.length} leftover pairs (need 4 for a set)` });

  // Lifeline: one per answer, from the first (most interesting) verified fact about it.
  const seen = new Set<string>();
  for (const f of verified) {
    const l = lifelineFrom(f, players, sc.teams);
    if ("why" in l) { dropped.push({ kind: "lifeline", why: `${f.id}: ${l.why}` }); continue; }
    if (seen.has(l.answer)) continue;
    seen.add(l.answer);
    Lifeline.parse(l);
    items.push({
      id: `lifeline:${f.id}`, type: "lifeline", match_id: sc.id, match_name: matchName,
      payload: { clue: l.clue, answerKind: l.answerKind },
      answer: { answer: l.answer },
      explanation: f.statement, fact_ids: [f.id],
    });
  }
  return { items, dropped };
}

/** Code check for a Pair It set. Returns a problem, or null if the set is valid. */
export function checkPairIt(set: { pairs: { player: string; stat: string; factId: string }[] }, verifiedIds: Set<string>): string | null {
  if (set.pairs.length !== 4) return `needs 4 pairs, has ${set.pairs.length}`;
  if (set.pairs.some((p) => !verifiedIds.has(p.factId))) return "a pair is not from a verified fact";
  if (new Set(set.pairs.map((p) => p.player)).size !== 4) return "players are not all different";
  if (new Set(set.pairs.map((p) => p.stat.toLowerCase())).size !== 4) return "stat values repeat";
  return null;
}

/** One stat per player, parsed from the BAT / BOWL evidence lines of verified facts. */
function pairPool(verified: FactRow[]): { player: string; stat: string; factId: string }[] {
  const out: { player: string; stat: string; factId: string }[] = [];
  for (const f of verified) {
    for (const line of f.evidence) {
      const bat = line.match(/^BAT [^:]+: (.+?) (\d+) off (\d+) balls,.*, (.+)$/);
      const bowl = line.match(/^BOWL [^:]+: (.+?) ([\d.]+) overs, \d+ maidens, (\d+) runs, (\d+) wickets/);
      let pair: { player: string; stat: string } | null = null;
      if (bat && Number(bat[2]) >= MIN_PAIR_RUNS) pair = { player: bat[1]!, stat: `${bat[2]}${bat[4] === "not out" ? "*" : ""} off ${bat[3]} ${bat[3] === "1" ? "ball" : "balls"}` };
      if (bowl && Number(bowl[4]) > 0) pair = { player: bowl[1]!, stat: `${bowl[4]} for ${bowl[3]} in ${bowl[2]} overs` };
      if (pair && !out.some((o) => o.player === pair!.player)) out.push({ ...pair, factId: f.id });
    }
  }
  return out;
}

const MIN_PAIR_RUNS = 20;

/** Is this fact worth a Lifeline? A ranking, a real innings or spell, or a team-level fact. */
function notable(f: FactRow): boolean {
  return f.evidence.some((line) => {
    if (/^(RANK |RESULT:|TOSS:|TOTAL )/.test(line)) return true;
    const runs = line.match(/^BAT [^:]+: .+? (\d+) off/);
    const wkts = line.match(/^BOWL [^:]+: .+?, (\d+) wickets/);
    return (runs && Number(runs[1]) >= 30) || (wkts && Number(wkts[1]) >= 2);
  });
}

function lifelineFrom(f: FactRow, players: string[], teams: string[]): Lifeline | { why: string } {
  if (!notable(f)) return { why: "not notable enough for a clue (needs a ranking, 30+ runs or 2+ wickets)" };
  // The answer is the first player named in the statement; a team only when no player is named
  // ("top scorer for South Africa Women: Sune Luus" is about Sune Luus, not the team).
  const firstOf = (names: string[]) => names
    .map((name) => ({ name, at: f.statement.indexOf(name) }))
    .filter((x) => x.at >= 0)
    .sort((a, b) => a.at - b.at || b.name.length - a.name.length)[0]?.name;
  const answer = firstOf(players) ?? firstOf(teams);
  if (!answer) return { why: "no player or team named in the fact" };
  const answerKind = teams.includes(answer) ? "team" : "player";
  const stand = answerKind === "team" ? "this team" : "this player";
  // Capitalise only at the start of the sentence: "This player scored…" but "…was this player from India".
  const clue = f.statement
    .split(answer)
    .map((part, i, all) => (i < all.length - 1 ? part + (part === "" || /[.!?]\s*$/.test(part) ? cap(stand) : stand) : part))
    .join("")
    .replace(/^./, (c) => c.toUpperCase());
  // Check: no part of the answer's name may remain (e.g. a surname elsewhere in the sentence).
  const leaked = answer.split(/\s+/).filter((part) => part.length > 2 && new RegExp(`\\b${escape(part)}\\b`, "i").test(clue));
  if (leaked.length > 0) return { why: `clue would reveal "${leaked.join(" ")}"` };
  return { answer, answerKind, clue, factId: f.id };
}

const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}
