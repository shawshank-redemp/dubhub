import type { Redis } from "ioredis";
import type { Pacer, Provider } from "../llm/client.js";
import { PREFIX } from "./redis.js";

// The per-provider rate limiter shared by every worker process. Same idea as the in-process pacer in
// client.ts, but the "next call at" time lives in Redis and is updated atomically by a Lua script, so
// 10 workers together never send more than one provider allows.
//   wait(p, interval): slot = max(now, next[p]); next[p] = slot + interval; sleep until slot
//   push(p, ms):       next[p] = max(next[p], now + ms)   (a 429's retry-after)
//   charge(p, ms):     next[p] = max(next[p], now) + ms   (Groq token budget: charges add up across workers)
// "now" is Redis's clock (TIME), so workers on different machines agree.

const RESERVE = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local nextAt = tonumber(redis.call('GET', KEYS[1]) or '0')
local slot = math.max(now, nextAt)
redis.call('SET', KEYS[1], slot + tonumber(ARGV[1]), 'PX', 3600000)
return slot - now`;

const PUSH = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local nextAt = tonumber(redis.call('GET', KEYS[1]) or '0')
redis.call('SET', KEYS[1], math.max(nextAt, now + tonumber(ARGV[1])), 'PX', 3600000)
return 0`;

const CHARGE = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local nextAt = tonumber(redis.call('GET', KEYS[1]) or '0')
redis.call('SET', KEYS[1], math.max(nextAt, now) + tonumber(ARGV[1]), 'PX', 3600000)
return 0`;

const key = (p: Provider) => `${PREFIX}:pacer:${p}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function redisPacer(redis: Redis): Pacer {
  return {
    async wait(provider, intervalMs) {
      const waitMs = Number(await redis.eval(RESERVE, 1, key(provider), String(intervalMs)));
      if (waitMs > 0) await sleep(waitMs);
    },
    async push(provider, ms) {
      await redis.eval(PUSH, 1, key(provider), String(Math.ceil(ms)));
    },
    async charge(provider, ms) {
      await redis.eval(CHARGE, 1, key(provider), String(Math.ceil(ms)));
    },
  };
}
