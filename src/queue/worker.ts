import { Worker, type Job } from "bullmq";
import { openDb, recordCall, type Db } from "../db.js";
import { setPacer, setUsageListener } from "../llm/client.js";
import { closeLock } from "./lock.js";
import { redisPacer } from "./pacer.js";
import { STAGES, type Stage } from "./queues.js";
import { PREFIX, redisConnection } from "./redis.js";
import * as stages from "./stages.js";

// `npm run worker`: one worker process. It consumes the stages in WORKER_STAGES (default: all five),
// WORKER_CONCURRENCY jobs at a time per stage (default 1). Run as many processes as you like; they share
// one rate limit per provider (Redis pacer) and one lock per match for the duplicate check.
//
// Crash safety comes from BullMQ's job locks: a job's lock lasts LOCK_MS and is renewed every LOCK_MS/2
// while the process is alive. If the process dies (kill -9), the lock lapses, the stalled-job check
// (every STALLED_MS) moves the job back to waiting, and any live worker runs it again. Each stage is
// idempotent (see stages.ts), so running a job twice repeats at most its LLM call, never its effects.

const LOCK_MS = 10_000;
const STALLED_MS = 5_000;
const name = process.env.WORKER_NAME ?? `w${process.pid}`;
const only = (process.env.WORKER_STAGES ?? STAGES.join(",")).split(",").map((s) => s.trim()) as Stage[];
const concurrency = Number(process.env.WORKER_CONCURRENCY ?? 1);
const quiet = process.env.WORKER_QUIET === "1";

const db = await openDb();
const redis = redisConnection();
setPacer(redisPacer(redis));
setUsageListener((r) => recordCall(db, r));

const run: Record<Stage, (db: Db, data: any) => Promise<void>> = stages;
const workers = only.map((stage) => {
  const w = new Worker(`trivia-${stage}`, async (job: Job) => {
    const started = Date.now();
    await run[stage](db, job.data);
    if (!quiet) console.log(`[${name}] ${stage} ${job.id} done in ${Date.now() - started} ms (attempt ${job.attemptsMade + 1})`);
  }, { name, prefix: PREFIX, connection: redisConnection(), concurrency, lockDuration: LOCK_MS, stalledInterval: STALLED_MS, maxStalledCount: 5 });
  w.on("failed", (job, err) => console.log(`[${name}] ${stage} ${job?.id} FAILED (attempt ${job?.attemptsMade}): ${err.message.slice(0, 200)}`));
  w.on("error", (err) => console.log(`[${name}] ${stage} worker error: ${err.message.slice(0, 200)}`));
  return w;
});
console.log(`[${name}] ready (prefix ${PREFIX}): stages ${only.join(", ")}, concurrency ${concurrency}${process.env.LLM_MOCK === "1" ? ", MOCK LLM" : ""}`);

// Graceful stop (Ctrl-C, SIGTERM): finish running jobs, then exit. kill -9 skips this on purpose in the crash test.
async function shutdown() {
  await Promise.all(workers.map((w) => w.close()));
  await closeLock();
  await redis.quit();
  db.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
