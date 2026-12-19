import { Redis } from "ioredis";

// One Redis for the job queues and the shared rate limiter. Local default: the trivia-redis container
// on port 6380 (`npm run redis:up`); 6379 is left alone in case another project uses it.
export const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6380";

/** BullMQ needs maxRetriesPerRequest: null on worker connections (blocking commands). */
export function redisConnection(): Redis {
  return new Redis(REDIS_URL, { maxRetriesPerRequest: null });
}

/** Namespace for every key this project writes in Redis (queues, rate limiter, locks). Test scripts use
 *  their own ("crash", "bench") so they can never wipe or consume the real pipeline's jobs. */
export const PREFIX = process.env.QUEUE_PREFIX ?? "trivia";
