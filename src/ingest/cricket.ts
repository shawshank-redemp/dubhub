import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { cricketEnv } from "../env.js";

// cricketdata.org client with a disk cache.
// Free plan = 100 calls/day, so every successful response is saved to data/raw/
// and read from disk on the next request. A match is never fetched twice.

const BASE_URL = "https://api.cricapi.com/v1";
const RAW_DIR = "data/raw";

type Raw = Record<string, unknown>;

// Only the list fields we use, checked against a real response (data/raw/_currentMatches-*.json).
export const MatchSummary = z.object({
  id: z.string(),
  name: z.string(),
  matchType: z.string().default("unknown"), // missing on some rows (seen on page 2 of the real list)
  status: z.string(),
  date: z.string(),
  matchEnded: z.boolean(),
  fantasyEnabled: z.boolean().optional(), // true = a full scorecard is usually available
});
export type MatchSummary = z.infer<typeof MatchSummary>;

/** Finished matches from the current-matches list, validated. */
export async function listFinishedMatches(pages = 1): Promise<MatchSummary[]> {
  const all: MatchSummary[] = [];
  for (let page = 0; page < pages; page++) {
    const body = await listCurrentMatches(page * 25);
    const rows = z.array(MatchSummary).parse(body.data ?? []);
    all.push(...rows);
    if (rows.length < 25) break; // last page
  }
  return all.filter((m) => m.matchEnded);
}

/** Recently finished and live matches. Cached once per day, so re-listing costs nothing. */
export function listCurrentMatches(offset = 0): Promise<Raw> {
  const today = new Date().toISOString().slice(0, 10);
  // Page 0 keeps its original cache name so the existing cached file is reused.
  const key = offset === 0 ? `_currentMatches-${today}` : `_currentMatches-${today}-o${offset}`;
  return cachedGet(key, "currentMatches", { offset: String(offset) });
}

/** Full scorecard for one match, cached forever at data/raw/<matchId>.json. */
export function getScorecard(matchId: string): Promise<Raw> {
  return cachedGet(matchId, "match_scorecard", { id: matchId });
}

async function cachedGet(cacheKey: string, endpoint: string, params: Record<string, string>): Promise<Raw> {
  const file = path.join(RAW_DIR, `${cacheKey}.json`);
  if (existsSync(file)) {
    console.log(`[cricket] cache hit: ${file} (no API call)`);
    return JSON.parse(await readFile(file, "utf8")) as Raw;
  }

  const body = await apiGet(endpoint, params);
  await mkdir(RAW_DIR, { recursive: true });
  await writeFile(file, JSON.stringify(body, null, 2));
  console.log(`[cricket] saved ${file}`);
  return body;
}

async function apiGet(endpoint: string, params: Record<string, string>): Promise<Raw> {
  const { CRICKETDATA_API_KEY } = cricketEnv();
  const url = new URL(`${BASE_URL}/${endpoint}`);
  url.search = new URLSearchParams({ apikey: CRICKETDATA_API_KEY, ...params }).toString();

  const res = await fetch(url);
  if (!res.ok) throw new Error(`[cricket] ${endpoint}: HTTP ${res.status}`);
  const body = (await res.json()) as Raw;

  // The API echoes the key back in the body; never write it to disk.
  delete body.apikey;
  logHits(endpoint, body.info);

  // Failures come back as HTTP 200 with status != "success". Don't cache those,
  // or a temporary error would be stuck on disk forever.
  if (body.status !== "success") {
    throw new Error(`[cricket] ${endpoint}: API status "${String(body.status)}": ${JSON.stringify(body.reason ?? body.info)}`);
  }
  return body;
}

function logHits(endpoint: string, info: unknown): void {
  const i = (info ?? {}) as Record<string, unknown>;
  // Checked against real responses: hitsUsed = cost of THIS call (scorecard = 10, list = 1),
  // hitsToday = running total for the day.
  console.log(`[cricket] live call ${endpoint}: cost ${i.hitsUsed} hits, used today ${i.hitsToday}/${i.hitsLimit}`);
}
