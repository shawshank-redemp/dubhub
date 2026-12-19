import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { RejectReason, Question, Fact } from "./schemas.js";
import type { Stored } from "./pipeline/checks/duplicate.js";

// SQLite storage. Plain SQL with portable types (TEXT, INTEGER, REAL, BLOB) so the
// same schema moves to Postgres (BLOB -> bytea, or a pgvector column for embeddings).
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
  reason           TEXT NOT NULL CHECK (reason IN ('bad_format', 'wrong_answer', 'ambiguous', 'duplicate')),
  explanation      TEXT NOT NULL,
  question_json    TEXT NOT NULL,              -- the full rejected question as written
  fact_statement   TEXT NOT NULL,
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS rejected_match ON rejected (match_id);
`;

export type Db = Database.Database;

export function openDb(file = DB_PATH): Db {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.exec(SCHEMA);
  return db;
}

export function insertQuestion(
  db: Db,
  row: { q: Question; coreQuestion: string; fact: Fact; runId: string; attempt: number; checkerNote: string; embedding: Float32Array },
): void {
  db.prepare(
    `INSERT INTO questions (id, match_id, fact_id, run_id, category, question, core_question, options_json, answer_index,
       fact_statement, evidence_json, checker_note, embedding, attempt, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.q.id, row.fact.matchId, row.fact.id, row.runId, row.q.category, row.q.question, row.coreQuestion,
    JSON.stringify(row.q.options), row.q.answerIndex, row.fact.statement, JSON.stringify(row.fact.sourceSnippets),
    row.checkerNote, Buffer.from(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength),
    row.attempt, new Date().toISOString(),
  );
}

export function insertRejected(
  db: Db,
  row: { q: unknown; questionId: string; fact: Fact; runId: string; attempt: number; final: boolean; reason: RejectReason; explanation: string },
): void {
  db.prepare(
    `INSERT INTO rejected (question_id, match_id, fact_id, run_id, attempt, final, reason, explanation,
       question_json, fact_statement, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.questionId, row.fact.matchId, row.fact.id, row.runId, row.attempt, row.final ? 1 : 0, row.reason,
    row.explanation, JSON.stringify(row.q), row.fact.statement, new Date().toISOString(),
  );
}

/** Stored questions of one match with their embeddings, for the duplicate check. */
export function storedForDuplicateCheck(db: Db, matchId: string): Stored[] {
  const rows = db.prepare(`SELECT id, core_question AS question, embedding FROM questions WHERE match_id = ?`).all(matchId) as { id: string; question: string; embedding: Buffer }[];
  return rows.map((r) => ({
    id: r.id,
    question: r.question,
    // Copy into a fresh, aligned buffer: SQLite's Buffer may not start on a 4-byte boundary.
    embedding: new Float32Array(new Uint8Array(r.embedding).buffer),
  }));
}
