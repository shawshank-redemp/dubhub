import type { Db } from "../db.js";
import { queue, STAGES } from "./queues.js";
import { PREFIX, redisConnection } from "./redis.js";

// Read-only views used by the CLI and the test scripts.

export async function queueCounts(): Promise<Record<string, Record<string, number>>> {
  const out: Record<string, Record<string, number>> = {};
  for (const s of STAGES) out[s] = await queue(s).getJobCounts("waiting", "active", "delayed", "prioritized", "failed");
  return out;
}

/** True when every match is extracted, no fact is pending, and no job is waiting or running. */
export async function isDone(db: Db, matchIds: string[]): Promise<boolean> {
  const marks = matchIds.map(() => "?").join(",");
  const m = (await db.execute({ sql: `SELECT COUNT(*) n FROM pipeline_matches WHERE extracted_at IS NOT NULL AND match_id IN (${marks})`, args: matchIds })).rows[0]!;
  if (Number(m.n) < matchIds.length) return false;
  const p = (await db.execute({ sql: `SELECT COUNT(*) n FROM facts WHERE outcome = 'pending' AND match_id IN (${marks})`, args: matchIds })).rows[0]!;
  if (Number(p.n) > 0) return false;
  const counts = await queueCounts();
  return Object.values(counts).every((c) => !c.waiting && !c.active && !c.delayed && !c.prioritized);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function waitUntilDone(db: Db, matchIds: string[], timeoutMs: number, onTick?: () => Promise<void>): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await isDone(db, matchIds)) return true;
    await onTick?.();
    await sleep(500);
  }
  return false;
}

/** Wipe the queues, limiter and locks of THIS prefix only. Refuses the real pipeline's prefix. */
export async function resetQueues(): Promise<void> {
  if (PREFIX === "trivia") throw new Error("resetQueues is for test prefixes only (set QUEUE_PREFIX)");
  for (const s of STAGES) await queue(s).obliterate({ force: true });
  const conn = redisConnection();
  const keys = await conn.keys(`${PREFIX}:*`);
  if (keys.length) await conn.del(...keys);
  await conn.quit();
}
