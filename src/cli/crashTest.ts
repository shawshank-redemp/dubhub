import { mkdir, writeFile } from "node:fs/promises";
import { openDb, type Db } from "../db.js";
import { enqueue, freshDb, MATCHES, MOCK_ENV, sleep, startWorker, stop } from "../queue/harness.js";
import { queueCounts, resetQueues, waitUntilDone } from "../queue/progress.js";
import { closeQueues, queue, STAGES } from "../queue/queues.js";

// `npm run test:crash` — rerunnable proof that a crash loses and duplicates nothing (mock LLM, own DB file).
//   1. two worker processes (A, B) start on the 3 cached matches
//   2. once work is under way and A is running jobs, A is killed with SIGKILL (no cleanup at all)
//   3. A is restarted; everything runs to the end
//   4. invariants are checked on the database
//   5. the same matches are enqueued again: nothing may change (idempotent re-run)
// Exit code 0 = every check passed.

const DB_PATH = "data/crash-test.db";
const LOGS = "logs/crash-test";
const env = { ...MOCK_ENV, DB_PATH, QUEUE_PREFIX: "crash", WORKER_CONCURRENCY: "2", MOCK_SPEED: process.env.MOCK_SPEED ?? "0.5" };
process.env.DB_PATH = DB_PATH;
// QUEUE_PREFIX=crash is set by the npm script (imports read it before this file's code runs).

freshDb(DB_PATH);
await resetQueues();
const db = await openDb(DB_PATH);
const started = Date.now();

let a = startWorker("A", env, LOGS);
const b = startWorker("B", env, LOGS);
await sleep(3000);
await enqueue(MATCHES);

// 2. Kill A in the middle of its own jobs (at least 15 question attempts exist and A holds 2+ active jobs).
let activeAtKill: string[] = [];
for (let i = 0; i < 600; i++) {
  const n = Number((await db.execute(`SELECT COUNT(*) n FROM candidates`)).rows[0]!.n);
  const mine = (await Promise.all(STAGES.map((s) => queue(s).getActive()))).flat().filter((j) => j.processedBy === "A");
  if (n >= 15 && mine.length >= 2) {
    activeAtKill = mine.map((j) => `${j.queueName.replace("trivia-", "")}:${j.id}`);
    break;
  }
  await sleep(100);
}
const before = await snapshot(db);
a.kill("SIGKILL");
await new Promise((r) => a.once("exit", r));
console.log(`killed A (SIGKILL) while it was running ${activeAtKill.length} jobs: ${activeAtKill.join(", ")}`);
console.log(`state at kill: ${JSON.stringify(before)}`);
await sleep(2000);
a = startWorker("A", env, LOGS);
console.log("restarted A");

// 3. Run to the end.
const finished = await waitUntilDone(db, MATCHES, 10 * 60_000);
const afterRun = await snapshot(db);
console.log(`run finished: ${finished} in ${((Date.now() - started) / 1000).toFixed(0)} s: ${JSON.stringify(afterRun)}`);

// 4. Invariants.
const checks: { name: string; ok: boolean; detail: string }[] = [];
const check = async (name: string, sql: string, expect: (v: number) => boolean) => {
  const v = Number((await db.execute(sql)).rows[0]!.n);
  checks.push({ name, ok: expect(v), detail: String(v) });
};
checks.push({ name: "run finished (no pending fact, no waiting/active job)", ok: finished, detail: String(finished) });
await check("no fact left pending", `SELECT COUNT(*) n FROM facts WHERE outcome = 'pending'`, (v) => v === 0);
await check("facts written once per match (count = recorded fact_count)",
  `SELECT COUNT(*) n FROM pipeline_matches m WHERE fact_count != (SELECT COUNT(*) FROM facts f WHERE f.match_id = m.match_id)`, (v) => v === 0);
await check("no fact statement stored twice in a match",
  `SELECT COUNT(*) n FROM (SELECT match_id, statement FROM facts GROUP BY match_id, statement HAVING COUNT(*) > 1)`, (v) => v === 0);
await check("at most one stored question per fact", `SELECT COUNT(*) n FROM (SELECT fact_id FROM questions GROUP BY fact_id HAVING COUNT(*) > 1)`, (v) => v === 0);
await check("stored questions = facts with outcome mcq",
  `SELECT ABS((SELECT COUNT(*) FROM questions) - (SELECT COUNT(*) FROM facts WHERE outcome = 'mcq')) n`, (v) => v === 0);
await check("no rejected row recorded twice", `SELECT COUNT(*) - COUNT(DISTINCT question_id) n FROM rejected`, (v) => v === 0);
await check("every question attempt decided (none stuck in written/checked)", `SELECT COUNT(*) n FROM candidates WHERE status IN ('written', 'checked')`, (v) => v === 0);
await check("at most 2 attempts per fact", `SELECT COUNT(*) n FROM (SELECT fact_id FROM candidates GROUP BY fact_id HAVING COUNT(*) > 2)`, (v) => v === 0);
await check("every rejected attempt has a rejected row", `SELECT COUNT(*) n FROM candidates c WHERE status = 'rejected' AND NOT EXISTS (SELECT 1 FROM rejected r WHERE r.question_id = c.id)`, (v) => v === 0);
await check("fact outcome matches its last attempt",
  `SELECT COUNT(*) n FROM facts f WHERE NOT (
     (f.outcome = 'mcq' AND EXISTS (SELECT 1 FROM candidates c WHERE c.fact_id = f.id AND c.status = 'accepted')) OR
     (f.outcome = 'lifeline_only' AND EXISTS (SELECT 1 FROM candidates c WHERE c.fact_id = f.id AND c.status = 'lifeline_only')) OR
     (f.outcome LIKE 'rejected:%' AND EXISTS (SELECT 1 FROM rejected r WHERE r.fact_id = f.id AND r.final = 1 AND f.outcome = 'rejected:' || r.reason)))`, (v) => v === 0);
const failed = Object.values(await queueCounts()).reduce((n, c) => n + (c.failed ?? 0), 0);
checks.push({ name: "no job failed permanently", ok: failed === 0, detail: String(failed) });

// The jobs A was running when it died were picked up again and finished (their unit of work is decided).
const lost = [];
for (const j of activeAtKill) {
  const [stage, id] = j.split(":") as [string, string];
  const cand = id.replace(/^(check|store)__/, "");
  if (stage === "check" || stage === "store") {
    const s = (await db.execute({ sql: `SELECT status FROM candidates WHERE id = ?`, args: [cand] })).rows[0]?.status;
    if (!s || s === "written" || s === "checked") lost.push(j);
  }
}
checks.push({ name: "jobs A was running when killed were finished by a worker", ok: activeAtKill.length > 0 && lost.length === 0, detail: `${activeAtKill.length} jobs, ${lost.length} unfinished` });

// Work the crash cost: LLM calls made twice for the same unit of work (allowed: at-least-once calls, exactly-once effects).
const repeated = (await db.execute(`SELECT label, COUNT(*) n FROM llm_calls WHERE stage != 'embed' GROUP BY label HAVING COUNT(*) > 1`)).rows
  .map((r) => `${r.label} x${r.n}`);

// 5. Idempotent re-run: enqueue the same matches again.
const callsBefore = afterRun.llmCalls;
await enqueue(MATCHES);
await sleep(3000);
await waitUntilDone(db, MATCHES, 60_000);
await sleep(2000);
const afterRerun = await snapshot(db);
checks.push({ name: "re-run: no new facts, questions, rejects, attempts", ok: JSON.stringify({ ...afterRerun, llmCalls: 0 }) === JSON.stringify({ ...afterRun, llmCalls: 0 }), detail: JSON.stringify(afterRerun) });
checks.push({ name: "re-run: no new LLM calls", ok: afterRerun.llmCalls === callsBefore, detail: `${callsBefore} -> ${afterRerun.llmCalls}` });

await stop([a, b]);
await closeQueues();
for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name}: ${c.detail}`);
console.log(`LLM calls repeated because of the crash (redone, effects not duplicated): ${repeated.length ? repeated.join(", ") : "none"}`);
const ok = checks.every((c) => c.ok);
console.log(ok ? "\nCRASH TEST PASSED" : "\nCRASH TEST FAILED");

await mkdir("metrics", { recursive: true });
const file = `metrics/crash-test-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
await writeFile(file, JSON.stringify({ llm: "MOCK", activeAtKill, before, afterRun, afterRerun, repeated, checks, ok }, null, 2) + "\n");
console.log(`Saved ${file}`);
db.close();
process.exit(ok ? 0 : 1);

async function snapshot(db: Db) {
  const n = async (sql: string) => Number((await db.execute(sql)).rows[0]!.n);
  return {
    facts: await n(`SELECT COUNT(*) n FROM facts`),
    questions: await n(`SELECT COUNT(*) n FROM questions`),
    rejected: await n(`SELECT COUNT(*) n FROM rejected`),
    attempts: await n(`SELECT COUNT(*) n FROM candidates`),
    lifelineOnly: await n(`SELECT COUNT(*) n FROM facts WHERE outcome = 'lifeline_only'`),
    llmCalls: await n(`SELECT COUNT(*) n FROM llm_calls`),
  };
}
