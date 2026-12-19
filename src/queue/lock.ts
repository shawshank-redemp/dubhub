import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import { PREFIX, redisConnection } from "./redis.js";

// A small Redis lock (SET NX PX + compare-and-delete). Used only by the store stage, around
// "read this match's stored questions -> duplicate check -> insert", which must not interleave.
// If the holder crashes, the lock expires after TTL_MS and the retried job takes it.

const TTL_MS = 15_000;
const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;
let redis: Redis | null = null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  redis ??= redisConnection();
  const key = `${PREFIX}:lock:${name}`, token = randomUUID();
  const started = Date.now();
  while ((await redis.set(key, token, "PX", TTL_MS, "NX")) !== "OK") {
    if (Date.now() - started > 2 * TTL_MS) throw new Error(`lock ${name}: not acquired in ${2 * TTL_MS} ms`);
    await sleep(25 + Math.random() * 50);
  }
  try {
    return await fn();
  } finally {
    await redis.eval(RELEASE, 1, key, token);
  }
}

export async function closeLock(): Promise<void> {
  await redis?.quit();
  redis = null;
}
