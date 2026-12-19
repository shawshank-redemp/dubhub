import { Queue, type JobsOptions } from "bullmq";
import { PREFIX, redisConnection } from "./redis.js";

// One queue per pipeline stage:  ingest -> extract -> write (5 facts per job) -> check (1 question per job) -> store
// Exactly-once EFFECTS come from the database, not from the queue: every stage first reads the state it
// would write, skips work that is already recorded, writes its result in one transaction, and only then
// enqueues the next stage. A job that crashes is retried by BullMQ (stalled-job detection), redoes at most
// its own LLM call, and enqueues its successors again; their fixed job ids make that a no-op while they exist.

export const STAGES = ["ingest", "extract", "write", "check", "store"] as const;
export type Stage = (typeof STAGES)[number];

export type IngestJob = { matchId: string };
export type ExtractJob = { matchId: string };
export type WriteJob = { matchId: string; factIds: string[]; attempt: number };
export type CheckJob = { matchId: string; candidateId: string };
export type StoreJob = { matchId: string; candidateId: string };

// Retries for anything the LLM client did not already handle (it waits out 429s itself):
// 5 attempts with exponential backoff 2 s, 4 s, 8 s, 16 s.
export const JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: { type: "exponential", delay: 2000 },
  // Completed jobs are removed, so a later re-run of a match can enqueue them again; the database
  // decides whether there is work left. Failed jobs are kept (for inspection) for a day.
  removeOnComplete: true,
  removeOnFail: { age: 24 * 3600 },
};

const queues = new Map<Stage, Queue>();
const connections: ReturnType<typeof redisConnection>[] = []; // BullMQ does not close connections it is given
export function queue(stage: Stage): Queue {
  if (!queues.has(stage)) {
    const connection = redisConnection();
    connections.push(connection);
    queues.set(stage, new Queue(`trivia-${stage}`, { connection, prefix: PREFIX, defaultJobOptions: JOB_OPTIONS }));
  }
  return queues.get(stage)!;
}

/** Job ids are derived from the data, so the same work is never queued twice at once. BullMQ ids may not contain ":". */
export const jobId = (...parts: (string | number)[]) => parts.join("__").replace(/:/g, "_");

export async function closeQueues(): Promise<void> {
  await Promise.all([...queues.values()].map((q) => q.close()));
  await Promise.all(connections.map((c) => c.quit()));
  queues.clear();
  connections.length = 0;
}
