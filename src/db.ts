import { mkdirSync } from "node:fs";
import path from "node:path";
import { createClient, type Client, type InStatement } from "@libsql/client";
import type { RejectReason, Question, Fact } from "./schemas.js";
import type { Stored } from "./pipeline/checks/duplicate.js";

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

CREATE TABLE IF NOT EXISTS answers (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id          TEXT NOT NULL,
  session_id       TEXT NOT NULL,
  choice_json      TEXT NOT NULL,
  correct          INTEGER NOT NULL,
  time_ms          INTEGER NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS answers_item ON answers (item_id);
`;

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
  let db: Client;
  if (dbTarget() === "turso") {
    const url = process.env.TURSO_DATABASE_URL, authToken = process.env.TURSO_AUTH_TOKEN;
    if (!url || !authToken) throw new Error("DB_TARGET=turso needs TURSO_DATABASE_URL and TURSO_AUTH_TOKEN");
    db = createClient({ url, authToken });
  } else {
    mkdirSync(path.dirname(file), { recursive: true });
    db = createClient({ url: `file:${file}` });
    await db.execute("PRAGMA journal_mode = WAL");
  }
  await db.executeMultiple(SCHEMA);
  return db;
}

const now = () => new Date().toISOString();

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

export async function insertAnswer(db: Db, a: { itemId: string; sessionId: string; choice: unknown; correct: boolean; timeMs: number }): Promise<number> {
  const rs = await db.execute({
    sql: `INSERT INTO answers (item_id, session_id, choice_json, correct, time_ms, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    args: [a.itemId, a.sessionId, JSON.stringify(a.choice), a.correct ? 1 : 0, Math.round(a.timeMs), now()],
  });
  return Number(rs.lastInsertRowid);
}

export async function answerStats(db: Db): Promise<{ answers: number; sessions: number; correctRate: number | null }> {
  const r = (await db.execute(`SELECT COUNT(*) n, COUNT(DISTINCT session_id) s, AVG(correct) c FROM answers`)).rows[0]!;
  return { answers: Number(r.n), sessions: Number(r.s), correctRate: r.c === null ? null : Number(r.c) };
}
