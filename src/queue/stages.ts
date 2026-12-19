import type { InStatement } from "@libsql/client";
import { now, storedForDuplicateCheck, type Db } from "../db.js";
import { getScorecard } from "../ingest/cricket.js";
import { parseScorecard, playersByTeam, roster, scorecardToText, type ScorecardText } from "../ingest/scorecard.js";
import { embed } from "../llm/client.js";
import { checkCorrectness } from "../pipeline/checks/correctness.js";
import { checkDuplicate, embeddingText } from "../pipeline/checks/duplicate.js";
import { checkFormat } from "../pipeline/checks/format.js";
import { checkOptions, isTwoWay, poolsFrom, type Pools } from "../pipeline/checks/options.js";
import { extractFacts } from "../pipeline/extractFacts.js";
import { writeQuestions, BATCH_SIZE, type MatchContext } from "../pipeline/writeQuestion.js";
import { newRunId } from "../runId.js";
import { Fact, Question, type RejectReason } from "../schemas.js";
import { withLock } from "./lock.js";
import { jobId, queue, type CheckJob, type ExtractJob, type IngestJob, type StoreJob, type WriteJob } from "./queues.js";

// The pipeline as queue stages. The rules are the same as src/pipeline/processFact.ts (one retry per fact,
// duplicates are not retried, a two-way question that passes the check makes the fact Lifeline-only);
// only the unit of work changes: write = up to 5 facts, check = 1 question, store = 1 question.
//
// Pattern in every stage (this is what makes them idempotent and crash-safe):
//   1. read the state; if this job's work is already recorded, skip to step 3
//   2. do the work (maybe an LLM call) and record ALL its effects in ONE transaction (db.batch)
//   3. enqueue the next stage from the recorded state (fixed job ids: re-adding is a no-op)
// A crash between 2 and 3 is safe: the retried job finds the state recorded and only does step 3.

export const MAX_ATTEMPTS = 2;

// ── match context (from the cached scorecard; no API call when cached) ──

type Match = { card: ScorecardText; ctx: MatchContext; pools: Pools };
const matchCache = new Map<string, Match>();

/** Mock runs may use "<matchId>~<n>" copies of a cached match to get more volume. */
function scorecardId(matchId: string): string {
  if (!matchId.includes("~")) return matchId;
  if (process.env.LLM_MOCK !== "1") throw new Error(`match copies (${matchId}) are only for mock runs`);
  return matchId.split("~")[0]!;
}

async function loadMatch(matchId: string): Promise<Match> {
  if (!matchCache.has(matchId)) {
    const sc = parseScorecard(await getScorecard(scorecardId(matchId)));
    const card = scorecardToText(sc);
    matchCache.set(matchId, { card, ctx: { header: card.header, players: playersByTeam(sc) }, pools: poolsFrom(roster(sc)) });
  }
  return matchCache.get(matchId)!;
}

// ── 1. ingest: read the scorecard, start the clock ──

export async function ingest(db: Db, { matchId }: IngestJob): Promise<void> {
  await loadMatch(matchId); // disk cache first; the cricket API only if this match was never fetched
  await db.execute({
    sql: `INSERT INTO pipeline_matches (match_id, run_id, ingested_at) VALUES (?, ?, ?) ON CONFLICT (match_id) DO NOTHING`,
    args: [matchId, newRunId(), now()],
  });
  await queue("extract").add("extract", { matchId }, { jobId: jobId("extract", matchId) });
}

// ── 2. extract: facts, once per match ──

export async function extract(db: Db, { matchId }: ExtractJob): Promise<void> {
  const m = (await db.execute({ sql: `SELECT run_id, extracted_at FROM pipeline_matches WHERE match_id = ?`, args: [matchId] })).rows[0];
  if (!m) throw new Error(`extract before ingest for ${matchId}`);
  if (!m.extracted_at) {
    const { card } = await loadMatch(matchId);
    const { facts, rejected } = await extractFacts(matchId, card, String(m.run_id));
    await db.batch([
      ...facts.map((f) => ({
        sql: `INSERT OR IGNORE INTO facts (id, match_id, run_id, statement, evidence_json, verified, outcome, created_at) VALUES (?, ?, ?, ?, ?, 0, 'pending', ?)`,
        args: [f.id, matchId, String(m.run_id), f.statement, JSON.stringify(f.sourceSnippets), now()],
      })),
      { sql: `UPDATE pipeline_matches SET extracted_at = ?, fact_count = ?, snippet_rejects = ? WHERE match_id = ? AND extracted_at IS NULL`, args: [now(), facts.length, rejected.length, matchId] },
    ], "write");
  }
  // Successors: every pending fact with no first attempt yet, in batches of BATCH_SIZE.
  const todo = (await db.execute({
    sql: `SELECT id FROM facts WHERE match_id = ? AND outcome = 'pending' AND id NOT IN (SELECT fact_id FROM candidates WHERE attempt = 1) ORDER BY id`,
    args: [matchId],
  })).rows.map((r) => String(r.id));
  for (let i = 0; i < todo.length; i += BATCH_SIZE) {
    const factIds = todo.slice(i, i + BATCH_SIZE);
    await queue("write").add("write", { matchId, factIds, attempt: 1 } satisfies WriteJob, { jobId: jobId("write", matchId, 1, factIds[0]!) });
  }
}

// ── 3. write: one LLM call for up to 5 facts, then the free code checks ──

export async function write(db: Db, { matchId, factIds, attempt }: WriteJob): Promise<void> {
  const facts = await pendingFacts(db, factIds);
  const done = new Set((await db.execute({
    sql: `SELECT fact_id FROM candidates WHERE attempt = ? AND fact_id IN (${factIds.map(() => "?").join(",")})`,
    args: [attempt, ...factIds],
  })).rows.map((r) => String(r.fact_id)));
  const todo = facts.filter((f) => !done.has(f.id));

  if (todo.length) {
    const { ctx, pools } = await loadMatch(matchId);
    const written = await writeQuestions(todo, ctx, attempt);
    const stmts: InStatement[] = [];
    todo.forEach((fact, i) => {
      const id = `${fact.id}-q${attempt}`;
      const w = written[i]!;
      const base = { id, fact, matchId, attempt };
      if ("error" in w) return stmts.push(...insertCandidate(base, null), ...reject({ ...base, q: null }, "bad_format", w.error));
      const q = w.question;
      const twoWay = isTwoWay(q, w.answerRole, pools);
      stmts.push(...insertCandidate(base, { q, core: w.coreQuestion, twoWay }));
      const format = checkFormat(q);
      if (!format.ok) return stmts.push(...reject({ ...base, q }, format.reason, format.explanation));
      if (!twoWay) {
        const options = checkOptions(q, w.answerRole, pools);
        if (!options.ok) stmts.push(...reject({ ...base, q }, options.reason, options.explanation));
      }
    });
    await db.batch(stmts, "write");
  }
  for (const f of factIds) await advance(db, `${f}-q${attempt}`);
}

// ── 4. check: one isolated correctness call per question ──

export async function check(db: Db, { matchId, candidateId }: CheckJob): Promise<void> {
  const c = await candidate(db, candidateId);
  if (c && c.status === "written") {
    const { ctx } = await loadMatch(matchId);
    const out = await checkCorrectness({ ...c.q!, evidence: c.fact.sourceSnippets }, ctx);
    const base = { id: c.id, fact: c.fact, matchId, attempt: c.attempt, q: c.q };
    let stmts: InStatement[];
    if ("unusable" in out) stmts = reject(base, "ambiguous", `checker reply unusable: ${out.unusable}`, "written");
    else if (!out.ok) stmts = reject(base, out.reason, out.explanation, "written");
    else if (c.twoWay) {
      // Verified, but a two-way answer (team, bat/bowl) is a coin flip as an MCQ: Lifeline only.
      stmts = [
        { sql: `UPDATE candidates SET status = 'lifeline_only', passed_check = 1, checker_note = ?, decided_at = ? WHERE id = ? AND status = 'written'`, args: [out.note ?? null, now(), c.id] },
        { sql: `UPDATE facts SET outcome = 'lifeline_only', verified = 1 WHERE id = ? AND outcome = 'pending'`, args: [c.fact.id] },
      ];
    } else {
      stmts = [{ sql: `UPDATE candidates SET status = 'checked', passed_check = 1, checker_note = ? WHERE id = ? AND status = 'written'`, args: [out.note ?? null, c.id] }];
    }
    await db.batch(stmts, "write");
  }
  await advance(db, candidateId);
}

// ── 5. store: duplicate check + insert, one match at a time ──

export async function store(db: Db, { matchId, candidateId }: StoreJob): Promise<void> {
  const c = await candidate(db, candidateId);
  if (c && c.status === "checked") {
    const q = c.q!;
    const [vector] = await embed([embeddingText(c.core!, q.options[q.answerIndex]!)]); // outside the lock: slow, and safe to repeat
    const embedding = Float32Array.from(vector!);
    // The duplicate check compares with what is stored for this match, so two questions of one match must
    // not be checked at the same time (both would pass). A per-match lock serialises them across workers.
    await withLock(`store:${matchId}`, async () => {
      const again = await candidate(db, candidateId);
      if (again?.status !== "checked") return; // another worker finished it while we embedded
      const dup = checkDuplicate(embedding, await storedForDuplicateCheck(db, matchId));
      const base = { id: c.id, fact: c.fact, matchId, attempt: c.attempt, q };
      const stmts: InStatement[] = dup.ok
        ? [
            {
              sql: `INSERT OR IGNORE INTO questions (id, match_id, fact_id, run_id, category, question, core_question, options_json, answer_index,
                   fact_statement, evidence_json, checker_note, embedding, attempt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              args: [q.id, matchId, c.fact.id, c.runId, q.category, q.question, c.core!, JSON.stringify(q.options), q.answerIndex, c.fact.statement,
                JSON.stringify(c.fact.sourceSnippets), c.checkerNote ?? "", new Uint8Array(embedding.buffer), c.attempt, now()],
            },
            { sql: `UPDATE candidates SET status = 'accepted', decided_at = ? WHERE id = ? AND status = 'checked'`, args: [now(), c.id] },
            { sql: `UPDATE facts SET outcome = 'mcq', verified = 1 WHERE id = ? AND outcome = 'pending'`, args: [c.fact.id] },
          ]
        : reject(base, "duplicate", dup.explanation, "checked");
      await db.batch(stmts, "write");
    });
  }
  await advance(db, candidateId);
}

// ── shared: what happens after a candidate's state changes ──

/** Enqueue the next step for a candidate, from its recorded state. Safe to call any number of times. */
async function advance(db: Db, candidateId: string): Promise<void> {
  const c = await candidate(db, candidateId);
  if (!c) return; // the fact was already final before this attempt was written
  const matchId = c.fact.matchId;
  if (c.status === "written") await queue("check").add("check", { matchId, candidateId } satisfies CheckJob, { jobId: jobId("check", candidateId) });
  if (c.status === "checked") await queue("store").add("store", { matchId, candidateId } satisfies StoreJob, { jobId: jobId("store", candidateId) });
  if (c.status === "rejected" && !c.final) {
    const next = c.attempt + 1;
    await queue("write").add("write", { matchId, factIds: [c.fact.id], attempt: next } satisfies WriteJob, { jobId: jobId("write", matchId, next, c.fact.id) });
  }
}

/** All DB effects of a rejection, as statements for one transaction. `from` guards against double decisions. */
function reject(
  c: { id: string; fact: Fact; matchId: string; attempt: number; q: Question | null },
  reason: RejectReason,
  explanation: string,
  from?: "written" | "checked",
): InStatement[] {
  // Final if no retry is left, or a duplicate (the same fact would give the same question again).
  const final = reason === "duplicate" || c.attempt >= MAX_ATTEMPTS;
  return [
    {
      sql: `UPDATE candidates SET status = 'rejected', reason = ?, explanation = ?, decided_at = ? WHERE id = ?${from ? ` AND status = '${from}'` : ""}`,
      args: [reason, explanation, now(), c.id],
    },
    {
      sql: `INSERT INTO rejected (question_id, match_id, fact_id, run_id, attempt, final, reason, explanation, question_json, fact_statement, created_at)
            SELECT ?, ?, ?, (SELECT run_id FROM pipeline_matches WHERE match_id = ?), ?, ?, ?, ?, ?, ?, ?
            WHERE NOT EXISTS (SELECT 1 FROM rejected WHERE question_id = ?)`,
      args: [c.id, c.matchId, c.fact.id, c.matchId, c.attempt, final ? 1 : 0, reason, explanation, JSON.stringify(c.q), c.fact.statement, now(), c.id],
    },
    ...(final
      ? [{
          sql: `UPDATE facts SET outcome = ?, verified = EXISTS (SELECT 1 FROM candidates WHERE fact_id = ? AND passed_check = 1) WHERE id = ? AND outcome = 'pending'`,
          args: [`rejected:${reason}`, c.fact.id, c.fact.id],
        }]
      : []),
  ];
}

function insertCandidate(
  c: { id: string; fact: Fact; matchId: string; attempt: number },
  w: { q: Question; core: string; twoWay: boolean } | null,
): InStatement[] {
  return [{
    sql: `INSERT OR IGNORE INTO candidates (id, fact_id, match_id, attempt, status, question_json, core_question, two_way, created_at) VALUES (?, ?, ?, ?, 'written', ?, ?, ?, ?)`,
    args: [c.id, c.fact.id, c.matchId, c.attempt, w ? JSON.stringify(w.q) : null, w?.core ?? null, w?.twoWay ? 1 : 0, now()],
  }];
}

type Candidate = {
  id: string; fact: Fact; attempt: number; status: string; q: Question | null; core: string | null;
  twoWay: boolean; final: boolean; checkerNote: string | null; runId: string;
};

async function candidate(db: Db, id: string): Promise<Candidate | null> {
  const r: any = (await db.execute({
    sql: `SELECT c.*, f.statement, f.evidence_json, f.run_id, rj.final AS final
          FROM candidates c JOIN facts f ON f.id = c.fact_id LEFT JOIN rejected rj ON rj.question_id = c.id WHERE c.id = ?`,
    args: [id],
  })).rows[0];
  if (!r) return null;
  return {
    id: r.id, attempt: Number(r.attempt), status: r.status, q: r.question_json ? Question.parse(JSON.parse(r.question_json)) : null,
    core: r.core_question, twoWay: Number(r.two_way) === 1, final: Number(r.final) === 1, checkerNote: r.checker_note, runId: r.run_id,
    fact: Fact.parse({ id: r.fact_id, matchId: r.match_id, statement: r.statement, sourceSnippets: JSON.parse(r.evidence_json) }),
  };
}

async function pendingFacts(db: Db, ids: string[]): Promise<Fact[]> {
  const rs = await db.execute({ sql: `SELECT * FROM facts WHERE outcome = 'pending' AND id IN (${ids.map(() => "?").join(",")}) ORDER BY id`, args: ids });
  return rs.rows.map((r: any) => Fact.parse({ id: r.id, matchId: r.match_id, statement: r.statement, sourceSnippets: JSON.parse(r.evidence_json) }));
}
