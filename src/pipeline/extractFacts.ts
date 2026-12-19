import { z } from "zod";
import type { ScorecardText } from "../ingest/scorecard.js";
import { callJson } from "../llm/client.js";
import { Fact } from "../schemas.js";

// Scorecard text -> small, checkable facts.
// The LLM proposes facts and quotes whole scorecard lines as evidence.
// Code then checks every quoted line exists word for word; facts that fail are
// returned in `rejected` (printed and counted, never silently dropped).

const MAX_FACTS = 25;

// What the LLM returns: facts without ids or matchId (code adds those).
const FactDraft = Fact.pick({ statement: true, sourceSnippets: true });
type FactDraft = z.infer<typeof FactDraft>;
const ExtractReply = z.object({ facts: z.array(FactDraft) });

export type SnippetReject = { statement: string; missingSnippets: string[]; why: "snippet_not_found" | "ranking_without_rank_line" };

// A fact that ranks players must quote a RANK line (computed in code). Words that signal a ranking:
const RANKING_WORDS = /\b(top scorer|top-scorer|best|worst|most|highest|lowest|fewest|least|only|shared|tied?)\b/i;
export type ExtractResult = { facts: Fact[]; rejected: SnippetReject[]; overLimit: FactDraft[] };

const SYSTEM = `You extract trivia facts from a cricket scorecard. You reply only with JSON.

Rules:
- Use ONLY information in the scorecard text. No outside knowledge about players, teams or history.
- One claim per fact. Never combine two claims in one fact (no "and", no "after winning the toss" add-ons); write two facts instead.
- Each fact is short and can be checked against the scorecard. Use full player names and team names exactly as written.
- sourceSnippets: copy every scorecard line needed to prove the fact, each as a COMPLETE line, character for character, including its prefix (e.g. "BAT Mumbai: ...").
- RANKINGS: never rank or compare players yourself. Every ranking fact (top scorer, best bowling figures, best or worst economy, highest or lowest strike rate, most sixes) must come from ONE "RANK" line and quote exactly that line. Say what the RANK line says and nothing more: same scope (team or match), same qualifier (e.g. "batters with at least 10 balls"). If the RANK line says TIE, the fact must say it was a tie and name everyone tied.
- No other comparison facts: if there is no RANK line for a ranking (e.g. most fours, most maidens, best economy for one team), do not state it.
- Only state numbers that appear in the quoted lines. Do not calculate new numbers (no sums, differences or required rates).
- Overs use cricket notation: 8.3 overs = 8 overs and 3 balls. "retd out" = retired out. "c A b B" = caught by A off bowler B; "lbw b B" = leg before wicket to B; "b B" = bowled by B.

Aim for 20 to ${MAX_FACTS} facts (never more than ${MAX_FACTS}), most interesting first. Cover ALL of these:
1. The result and the margin; the toss.
2. The top scorer of EACH team, and the top scorer of the match (from RANK lines).
3. Best bowling figures for EACH team, and for the match (from RANK lines).
4. Milestones: 50s, 100s, 3+ wicket hauls, not-out innings in a chase.
5. Strike rates: the highest AND the lowest (from RANK lines).
6. Economy: the best AND the worst (from RANK lines).
7. Who dismissed whom for the key batters (each team's top scorers and the not-out or 50+ batters): how they got out and to which bowler, and who took the catch.
8. Most sixes (from the RANK line).
Skip trivial facts: extras, wides and no-balls, low tail-end scores, unremarkable spells.

Reply as: {"facts": [{"statement": "...", "sourceSnippets": ["<full line>", "..."]}]}`;

// Cost optimisation (EXTRACT_LINE_REFS=1, off by default): the scorecard is sent with numbered lines and
// the model cites line numbers instead of copying each evidence line out in full. Code maps the numbers
// back to the exact lines, so every check below is unchanged (a number with no line = snippet_not_found).
const LINE_REFS = process.env.EXTRACT_LINE_REFS === "1";
// Seen in a real run: the model echoed the "[n]" notation and returned [[2]] instead of [2]. Accept and flatten
// that shape; every number is still checked against the real lines below.
const LineNumbers = z.array(z.union([z.number().int(), z.array(z.number().int())])).min(1).transform((xs) => xs.flat());
const ExtractReplyRefs = z.object({ facts: z.array(z.object({ statement: z.string().min(1), lines: LineNumbers })) });
const SYSTEM_REFS = SYSTEM
  .replace(/- sourceSnippets: .*\n/, "- lines: the numbers (shown in [brackets]) of every scorecard line needed to prove the fact.\n")
  .replace("and quote exactly that line", "and cite exactly that line")
  .replace(/Reply as: .*$/, `Reply as: {"facts": [{"statement": "...", "lines": [<line numbers>]}]}`);

/** The prompt in use (for inspection and metrics). */
export const extractionPrompt = () => (LINE_REFS ? SYSTEM_REFS : SYSTEM);

/** "[1] MATCH: ...", blank lines kept but not numbered, so [n] is card.lines[n - 1]. */
export function numbered(card: ScorecardText): string {
  let n = 0;
  return card.text.split("\n").map((l) => (l.length ? `[${++n}] ${l}` : "")).join("\n");
}

async function drafts(matchId: string, card: ScorecardText): Promise<FactDraft[]> {
  if (!LINE_REFS) {
    const reply = await callJson({ label: `extractFacts:${matchId}`, system: SYSTEM, user: `Scorecard:\n\n${card.text}`, schema: ExtractReply, temperature: 0 });
    return reply.facts;
  }
  const reply = await callJson({ label: `extractFacts:${matchId}`, system: SYSTEM_REFS, user: `Scorecard:\n\n${numbered(card)}`, schema: ExtractReplyRefs, temperature: 0 });
  return reply.facts.map((f) => ({ statement: f.statement, sourceSnippets: f.lines.map((n) => card.lines[n - 1] ?? `(no line ${n})`) }));
}

/** runId keeps ids unique across runs: the LLM numbers facts differently each run, so "f3" alone is not stable. */
export async function extractFacts(matchId: string, card: ScorecardText, runId: string): Promise<ExtractResult> {
  const reply = { facts: await drafts(matchId, card) };

  // Exact whole-line match (after trimming spaces). Stricter than a substring check:
  // a snippet like "112" would be "in" the text but proves nothing.
  const knownLines = new Set(card.lines.map((l) => l.trim()));
  const facts: Fact[] = [];
  const rejected: SnippetReject[] = [];

  const kept = reply.facts.slice(0, MAX_FACTS);
  const overLimit = reply.facts.slice(MAX_FACTS);

  for (const draft of kept) {
    const missingSnippets = draft.sourceSnippets.filter((s) => !knownLines.has(s.trim()));
    if (missingSnippets.length > 0) {
      rejected.push({ statement: draft.statement, missingSnippets, why: "snippet_not_found" });
      continue;
    }
    // The LLM may not rank on its own: a ranking claim must rest on a RANK line.
    if (RANKING_WORDS.test(draft.statement) && !draft.sourceSnippets.some((s) => s.trim().startsWith("RANK "))) {
      rejected.push({ statement: draft.statement, missingSnippets: [], why: "ranking_without_rank_line" });
      continue;
    }
    facts.push(Fact.parse({ id: `${matchId}-${runId}-f${facts.length + 1}`, matchId, ...draft }));
  }

  return { facts, rejected, overLimit };
}
