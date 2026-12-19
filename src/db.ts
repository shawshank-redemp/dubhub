import { mkdirSync } from "node:fs";
import path from "node:path";
import { createClient, type Client, type InStatement } from "@libsql/client";
import type { RejectReason, Question, Fact } from "./schemas.js";
import type { Stored } from "./pipeline/checks/duplicate.js";
import { BAND_EDGES } from "./difficultyBand.js";

// SQLite storage through libSQL (@libsql/client): a local file in development, Turso (hosted libSQL)
// in production. Same SQL and schema for both. Plain SQL with portable types (TEXT, INTEGER, REAL,
// BLOB) so the schema also moves to Postgres (BLOB -> bytea, or a pgvector column for embeddings).
//
// Which database: DB_TARGET=local (default) -> file DB_PATH (data/trivia.db).
//                 DB_TARGET=turso           -> TURSO_DATABASE_URL + TURSO_AUTH_TOKEN.
// Turso is only used when DB_TARGET=turso is set explicitly: having the Turso keys in .env must not
// make a dev run write to production.
// Accepted questions go in `questions`; every failed attempt goes in `rejected`
// with its reason and the checker's explanation. Nothing is dropped silently.

const DB_PATH = process.env.DB_PATH ?? "data/trivia.db";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS questions (
  id               TEXT PRIMARY KEY,           -- <matchId>-<runId>-f<n>-q<attempt>
  match_id         TEXT NOT NULL,
  fact_id          TEXT NOT NULL,
  run_id           TEXT NOT NULL,
  category         TEXT NOT NULL,
  question         TEXT NOT NULL,
  core_question    TEXT NOT NULL,              -- question without match context (duplicate check)
  options_json     TEXT NOT NULL,              -- JSON array of 4 strings
  answer_index     INTEGER NOT NULL CHECK (answer_index BETWEEN 0 AND 3),
  fact_statement   TEXT NOT NULL,
  evidence_json    TEXT NOT NULL,              -- JSON array of scorecard lines
  checker_note     TEXT,                       -- the checker's working when it agreed
  embedding        BLOB NOT NULL,              -- Float32 vector, for the duplicate check
  attempt          INTEGER NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS questions_match ON questions (match_id);

CREATE TABLE IF NOT EXISTS rejected (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id      TEXT NOT NULL,
  match_id         TEXT NOT NULL,
  fact_id          TEXT NOT NULL,
  run_id           TEXT NOT NULL,
  attempt          INTEGER NOT NULL,
  final            INTEGER NOT NULL,           -- 1 = no retry left for this fact
  reason           TEXT NOT NULL CHECK (reason IN ('bad_format', 'bad_options', 'wrong_answer', 'ambiguous', 'duplicate')),
  explanation      TEXT NOT NULL,
  question_json    TEXT NOT NULL,              -- the full rejected question as written
  fact_statement   TEXT NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rejected_match ON rejected (match_id);

-- Every extracted fact, with whether it was verified. Pair It and Lifeline use only verified = 1.
CREATE TABLE IF NOT EXISTS facts (
  id               TEXT PRIMARY KEY,
  match_id         TEXT NOT NULL,
  run_id           TEXT NOT NULL,
  statement        TEXT NOT NULL,
  evidence_json    TEXT NOT NULL,
  verified         INTEGER NOT NULL,           -- 1 = its question passed the correctness check
  outcome          TEXT NOT NULL,              -- mcq | lifeline_only | rejected:<reason>
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS facts_match ON facts (match_id);

-- What the feed serves. payload_json is safe to send; answer_json never leaves the server.
CREATE TABLE IF NOT EXISTS items (
  id               TEXT PRIMARY KEY,
  type             TEXT NOT NULL CHECK (type IN ('mcq', 'pairit', 'lifeline')),
  match_id         TEXT NOT NULL,
  match_name       TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  answer_json      TEXT NOT NULL,
  explanation      TEXT NOT NULL,              -- shown after answering: the fact(s) behind the item
  fact_ids_json    TEXT NOT NULL,
  difficulty       REAL NOT NULL,
  difficulty_json  TEXT NOT NULL,              -- every part of the score (see schemas.ts Difficulty)
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS items_difficulty ON items (difficulty);

-- Answers are a log: nothing in the code deletes or rewrites them (the seed touches only items).
CREATE TABLE IF NOT EXISTS answers (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id          TEXT NOT NULL,
  session_id       TEXT NOT NULL,              -- the anonymous player id (players.id)
  choice_json      TEXT NOT NULL,
  correct          INTEGER NOT NULL,
  time_ms          INTEGER NOT NULL,
  created_at       TEXT NOT NULL,
  item_type        TEXT,                       -- copied from the item when answered, so stats survive
  difficulty       REAL                        --   a later seed removing or re-rating the item
);
CREATE INDEX IF NOT EXISTS answers_item ON answers (item_id);
CREATE INDEX IF NOT EXISTS answers_session ON answers (session_id);

-- Queue pipeline state (Phase 4). Each stage reads this before doing work and writes its result in one
-- transaction, so a retried or re-run job never repeats an effect.
CREATE TABLE IF NOT EXISTS pipeline_matches (
  match_id         TEXT PRIMARY KEY,
  run_id           TEXT NOT NULL,              -- fixed at first ingest; re-runs reuse it (same fact ids)
  ingested_at      TEXT NOT NULL,              -- scorecard read: the start of "scorecard -> stored"
  extracted_at     TEXT,                       -- facts written (NULL = extraction still to do)
  fact_count       INTEGER,
  snippet_rejects  INTEGER
);

-- One row per question attempt: <factId>-q<attempt>, the same id used in questions / rejected.
CREATE TABLE IF NOT EXISTS candidates (
  id               TEXT PRIMARY KEY,
  fact_id          TEXT NOT NULL,
  match_id         TEXT NOT NULL,
  attempt          INTEGER NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('written', 'checked', 'rejected', 'accepted', 'lifeline_only')),
  question_json    TEXT,                       -- NULL if the writer returned nothing usable
  core_question    TEXT,
  two_way          INTEGER NOT NULL DEFAULT 0, -- team / bat-or-bowl answer: Lifeline only if verified
  passed_check     INTEGER NOT NULL DEFAULT 0, -- 1 = the correctness check accepted it
  reason           TEXT,
  explanation      TEXT,
  checker_note     TEXT,
  created_at       TEXT NOT NULL,
  decided_at       TEXT
);
CREATE INDEX IF NOT EXISTS candidates_fact ON candidates (fact_id);
CREATE INDEX IF NOT EXISTS candidates_match ON candidates (match_id);

-- Every LLM / embedding call made by queue workers: tokens for the cost report, API time for latency.
CREATE TABLE IF NOT EXISTS llm_calls (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  stage            TEXT NOT NULL,              -- extractFacts | writeQuestion | checkCorrectness | embed
  label            TEXT NOT NULL,
  provider         TEXT NOT NULL,
  model            TEXT NOT NULL,
  input_tokens     INTEGER NOT NULL,
  output_tokens    INTEGER NOT NULL,
  thinking_tokens  INTEGER NOT NULL,
  api_ms           INTEGER NOT NULL,
  mock             INTEGER NOT NULL,
  created_at       TEXT NOT NULL
);

-- Playtest: one row per anonymous player (a random id kept in the browser's localStorage; nothing personal).
CREATE TABLE IF NOT EXISTS players (
  id               TEXT PRIMARY KEY,
  watched          TEXT NOT NULL CHECK (watched IN ('yes', 'highlights', 'no')),
  match_name       TEXT NOT NULL,              -- the match the question was about
  created_at       TEXT NOT NULL
);
`;

// Columns added after the first deploy. Migrations only ADD (never drop or rewrite), so running them
// on every start is safe and an existing production database keeps every row.
const ADDED_COLUMNS: { table: string; column: string; type: string }[] = [
  { table: "answers", column: "item_type", type: "TEXT" },
  { table: "answers", column: "difficulty", type: "REAL" },
];

async function migrate(db: Db): Promise<void> {
  for (const { table, column, type } of ADDED_COLUMNS) {
    const cols = (await db.execute(`PRAGMA table_info(${table})`)).rows.map((r) => String(r.name));
    if (!cols.includes(column)) await db.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  // Answers logged before item_type existed: fill it from the item, if the item is still there.
  await db.execute(`UPDATE answers SET
      item_type = (SELECT type FROM items WHERE items.id = answers.item_id),
      difficulty = (SELECT difficulty FROM items WHERE items.id = answers.item_id)
    WHERE item_type IS NULL AND item_id IN (SELECT id FROM items)`);
}

export type Db = Client;

export function dbTarget(): "local" | "turso" {
  const t = process.env.DB_TARGET ?? "local";
  if (t !== "local" && t !== "turso") throw new Error(`DB_TARGET must be "local" or "turso", got "${t}"`);
  return t;
}

/** A short, secret-free description of where the data goes, for logs. */
export function dbLabel(): string {
  return dbTarget() === "turso" ? `turso (${new URL(process.env.TURSO_DATABASE_URL!.replace(/^libsql:/, "https:")).host})` : `file ${DB_PATH}`;
}

export async function openDb(file = DB_PATH): Promise<Db> {
  // On Render the disk is thrown away on every deploy: a local file there would lose every answer.
  if (process.env.RENDER && dbTarget() !== "turso") throw new Error("On Render, set DB_TARGET=turso: a local database file would be lost on every redeploy");
  let db: Client;
  if (dbTarget() === "turso") {
    const url = process.env.TURSO_DATABASE_URL, authToken = process.env.TURSO_AUTH_TOKEN;
    if (!url || !authToken) throw new Error("DB_TARGET=turso needs TURSO_DATABASE_URL and TURSO_AUTH_TOKEN");
    db = createClient({ url, authToken });
  } else {
    mkdirSync(path.dirname(file), { recursive: true });
    db = createClient({ url: `file:${file}` });
    await db.execute("PRAGMA journal_mode = WAL");
    // Several worker processes share this file: wait for a lock instead of failing with SQLITE_BUSY.
    await db.execute("PRAGMA busy_timeout = 10000");
  }
  await db.executeMultiple(SCHEMA);
  await migrate(db);
  return db;
}

export const now = () => new Date().toISOString();

export async function insertQuestion(
  db: Db,
  row: { q: Question; coreQuestion: string; fact: Fact; runId: string; attempt: number; checkerNote: string; embedding: Float32Array },
): Promise<void> {
  await db.execute({
    sql: `INSERT INTO questions (id, match_id, fact_id, run_id, category, question, core_question, options_json, answer_index,
       fact_statement, evidence_json, checker_note, embedding, attempt, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      row.q.id, row.fact.matchId, row.fact.id, row.runId, row.q.category, row.q.question, row.coreQuestion,
      JSON.stringify(row.q.options), row.q.answerIndex, row.fact.statement, JSON.stringify(row.fact.sourceSnippets),
      row.checkerNote, new Uint8Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength),
      row.attempt, now(),
    ],
  });
}

export async function insertRejected(
  db: Db,
  row: { q: unknown; questionId: string; fact: Fact; runId: string; attempt: number; final: boolean; reason: RejectReason; explanation: string },
): Promise<void> {
  await db.execute({
    sql: `INSERT INTO rejected (question_id, match_id, fact_id, run_id, attempt, final, reason, explanation,
       question_json, fact_statement, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [row.questionId, row.fact.matchId, row.fact.id, row.runId, row.attempt, row.final ? 1 : 0, row.reason,
      row.explanation, JSON.stringify(row.q ?? null), row.fact.statement, now()],
  });
}

/** Stored questions of one match with their embeddings, for the duplicate check. */
export async function storedForDuplicateCheck(db: Db, matchId: string): Promise<Stored[]> {
  const rs = await db.execute({ sql: `SELECT id, core_question AS question, embedding FROM questions WHERE match_id = ?`, args: [matchId] });
  return rs.rows.map((r) => ({
    id: String(r.id),
    question: String(r.question),
    // Copy into a fresh, aligned buffer: a BLOB may not start on a 4-byte boundary.
    embedding: new Float32Array(new Uint8Array(r.embedding as ArrayBuffer).slice().buffer),
  }));
}

export async function insertFact(db: Db, row: { fact: Fact; runId: string; verified: boolean; outcome: string }): Promise<void> {
  await db.execute({
    sql: `INSERT INTO facts (id, match_id, run_id, statement, evidence_json, verified, outcome, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [row.fact.id, row.fact.matchId, row.runId, row.fact.statement, JSON.stringify(row.fact.sourceSnippets), row.verified ? 1 : 0, row.outcome, now()],
  });
}

export type FactRow = { id: string; match_id: string; statement: string; evidence: string[]; verified: boolean; outcome: string };
export async function factsForMatch(db: Db, matchId: string): Promise<FactRow[]> {
  const rs = await db.execute({ sql: `SELECT * FROM facts WHERE match_id = ? ORDER BY created_at, id`, args: [matchId] });
  return rs.rows.map((r: any) => ({
    id: r.id, match_id: r.match_id, statement: r.statement, evidence: JSON.parse(r.evidence_json), verified: Number(r.verified) === 1, outcome: r.outcome,
  }));
}

export type QuestionRow = { id: string; match_id: string; fact_id: string; question: string; options: string[]; answer_index: number; fact_statement: string };
export async function questionsForMatch(db: Db, matchId: string): Promise<QuestionRow[]> {
  const rs = await db.execute({ sql: `SELECT * FROM questions WHERE match_id = ? ORDER BY created_at`, args: [matchId] });
  return rs.rows.map((r: any) => ({
    id: r.id, match_id: r.match_id, fact_id: r.fact_id, question: r.question, options: JSON.parse(r.options_json), answer_index: Number(r.answer_index), fact_statement: r.fact_statement,
  }));
}

export type ItemRow = {
  id: string; type: "mcq" | "pairit" | "lifeline"; match_id: string; match_name: string;
  payload: unknown; answer: unknown; explanation: string; fact_ids: string[]; difficulty: number; difficulty_parts: unknown;
};

/** Remove items (of the given matches, or all) whose id is not in keepIds. Answers are kept: they are a log. */
export async function deleteItemsExcept(db: Db, keepIds: string[], matchIds?: string[]): Promise<number> {
  const keep = new Set(keepIds);
  const rs = await db.execute(`SELECT id, match_id FROM items`);
  const stale = rs.rows.filter((r) => !keep.has(String(r.id)) && (!matchIds || matchIds.includes(String(r.match_id))));
  if (stale.length) await db.batch(stale.map((r) => ({ sql: `DELETE FROM items WHERE id = ?`, args: [String(r.id)] })), "write");
  return stale.length;
}

/** Insert or replace by id, so re-seeding is idempotent. */
export function upsertItemStatement(item: ItemRow): InStatement {
  return {
    sql: `INSERT INTO items (id, type, match_id, match_name, payload_json, answer_json, explanation, fact_ids_json, difficulty, difficulty_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET type = excluded.type, match_id = excluded.match_id, match_name = excluded.match_name,
       payload_json = excluded.payload_json, answer_json = excluded.answer_json, explanation = excluded.explanation,
       fact_ids_json = excluded.fact_ids_json, difficulty = excluded.difficulty, difficulty_json = excluded.difficulty_json`,
    args: [item.id, item.type, item.match_id, item.match_name, JSON.stringify(item.payload), JSON.stringify(item.answer), item.explanation,
      JSON.stringify(item.fact_ids), item.difficulty, JSON.stringify(item.difficulty_parts), now()],
  };
}

export async function upsertItem(db: Db, item: ItemRow): Promise<void> {
  await db.execute(upsertItemStatement(item));
}

/** Upsert many items in one transaction (one round trip to Turso). */
export async function upsertItems(db: Db, items: ItemRow[]): Promise<void> {
  if (items.length) await db.batch(items.map(upsertItemStatement), "write");
}

export async function allItems(db: Db): Promise<ItemRow[]> {
  const rs = await db.execute(`SELECT * FROM items`);
  return rs.rows.map((r: any) => ({
    id: r.id, type: r.type, match_id: r.match_id, match_name: r.match_name, payload: JSON.parse(r.payload_json), answer: JSON.parse(r.answer_json),
    explanation: r.explanation, fact_ids: JSON.parse(r.fact_ids_json), difficulty: Number(r.difficulty), difficulty_parts: JSON.parse(r.difficulty_json),
  }));
}

export async function insertAnswer(
  db: Db,
  a: { itemId: string; playerId: string; choice: unknown; correct: boolean; timeMs: number; itemType: string; difficulty: number },
): Promise<number> {
  const rs = await db.execute({
    sql: `INSERT INTO answers (item_id, session_id, choice_json, correct, time_ms, created_at, item_type, difficulty) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [a.itemId, a.playerId, JSON.stringify(a.choice), a.correct ? 1 : 0, Math.round(a.timeMs), now(), a.itemType, a.difficulty],
  });
  return Number(rs.lastInsertRowid);
}

/** One LLM / embedding call's usage (written by queue workers and by `generate`). */
export async function recordCall(db: Db, r: { stage: string; label: string; provider: string; model: string; input: number; output: number; thinking: number; apiMs: number; mock: boolean }): Promise<void> {
  await db.execute({
    sql: `INSERT INTO llm_calls (stage, label, provider, model, input_tokens, output_tokens, thinking_tokens, api_ms, mock, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [r.stage, r.label, r.provider, r.model, r.input, r.output, r.thinking, r.apiMs, r.mock ? 1 : 0, now()],
  });
}

/** First-visit answer. Upsert: answering again (e.g. after clearing the page) keeps one row per player. */
export async function upsertPlayer(db: Db, p: { id: string; watched: "yes" | "highlights" | "no"; matchName: string }): Promise<void> {
  await db.execute({
    sql: `INSERT INTO players (id, watched, match_name, created_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET watched = excluded.watched, match_name = excluded.match_name`,
    args: [p.id, p.watched, p.matchName, now()],
  });
}

// ── Playtest stats (the private /stats page). Plain GROUP BY queries; portable to Postgres. ──

export type Group = { group: string; players: number; answers: number; correct: number | null; predicted?: number | null };
export type ItemResult = { itemId: string; itemType: string; text: string | null; predicted: number; answers: number; correct: number };
export type PlaytestStats = {
  playersAsked: number; playersAnswering: number; answers: number; correct: number | null;
  byWatched: Group[]; byFormat: Group[]; byBand: Group[]; items: ItemResult[];
};

const BAND_SQL = `CASE WHEN a.difficulty IS NULL THEN 'unknown' WHEN a.difficulty < ${BAND_EDGES.medium} THEN 'Easy'
  WHEN a.difficulty < ${BAND_EDGES.hard} THEN 'Medium' ELSE 'Hard' END`;

export async function playtestStats(db: Db): Promise<PlaytestStats> {
  const one = async (sql: string) => (await db.execute(sql)).rows[0]!;
  const groups = async (key: string, extra = "") =>
    (await db.execute(`SELECT ${key} AS g, COUNT(DISTINCT a.session_id) AS p, COUNT(*) AS n, AVG(a.correct) AS c${extra}
      FROM answers a LEFT JOIN players pl ON pl.id = a.session_id GROUP BY g ORDER BY n DESC`)).rows.map((r: any) => ({
      group: String(r.g), players: Number(r.p), answers: Number(r.n), correct: r.c === null ? null : Number(r.c),
      ...(extra ? { predicted: r.d === null ? null : Number(r.d) } : {}),
    }));
  const totals = await one(`SELECT COUNT(*) n, COUNT(DISTINCT session_id) p, AVG(correct) c FROM answers`);
  const asked = await one(`SELECT COUNT(*) n FROM players`);
  // Players who answered the first screen but have not answered an item yet still count in their group.
  const byWatched = await groups(`COALESCE(pl.watched, 'not asked')`);
  for (const r of (await db.execute(`SELECT watched g, COUNT(*) n FROM players WHERE id NOT IN (SELECT session_id FROM answers) GROUP BY watched`)).rows) {
    const g = byWatched.find((x) => x.group === r.g);
    if (g) g.players += Number(r.n);
    else byWatched.push({ group: String(r.g), players: Number(r.n), answers: 0, correct: null });
  }
  const items = (await db.execute(`SELECT a.item_id id, MAX(a.item_type) t, AVG(a.difficulty) d, COUNT(*) n, AVG(a.correct) c,
      MAX(i.payload_json) payload FROM answers a LEFT JOIN items i ON i.id = a.item_id
      WHERE a.difficulty IS NOT NULL GROUP BY a.item_id ORDER BY n DESC, a.item_id`)).rows.map((r: any) => ({
    itemId: String(r.id), itemType: String(r.t), predicted: Number(r.d), answers: Number(r.n), correct: Number(r.c),
    text: r.payload ? itemText(JSON.parse(r.payload)) : null,
  }));
  return {
    playersAsked: Number(asked.n), playersAnswering: Number(totals.p), answers: Number(totals.n),
    correct: totals.c === null ? null : Number(totals.c),
    byWatched,
    byFormat: await groups(`COALESCE(a.item_type, 'unknown')`),
    byBand: await groups(BAND_SQL, `, AVG(a.difficulty) AS d`),
    items,
  };
}

function itemText(p: { question?: string; clue?: string; title?: string }): string | null {
  return p.question ?? p.clue ?? p.title ?? null;
}
