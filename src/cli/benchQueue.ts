import { readFile, mkdir, rm, writeFile } from "node:fs/promises";
import { openDb } from "../db.js";
import { enqueue, freshDb, MATCHES, MOCK_ENV, sleep, startWorker, stop } from "../queue/harness.js";
import { resetQueues, waitUntilDone } from "../queue/progress.js";
import { closeQueues } from "../queue/queues.js";

// `npm run bench:queue -- [workers...] [--copies N] [--free]`   (default: 1 5 10 workers, 2 copies)
// THROUGHPUT WITH A MOCK LLM. Every number this prints is a mock-LLM number: queues, workers, database,
// checks and rate limiter are real; the LLM and embedding calls are src/llm/mock.ts (lognormal latency
// around medians from this project's real calls, 5% 429s, 5% flaky replies).
// "N workers" = N worker processes, each taking one job at a time from every stage.
// Workload: the 3 cached matches x N copies ("<id>~k", mock only), enqueued at once.
// Runs under QUEUE_PREFIX=bench (set by the npm script), apart from the real pipeline's queues.
// --free applies the free-tier limits instead of paid-tier-like ones (Gemini 15/min, Groq 8,000 tokens/min).

const args = process.argv.slice(2);
const free = args.includes("--free");
const copiesAt = args.indexOf("--copies");
const copies = copiesAt >= 0 ? Number(args[copiesAt + 1]) : 2;
const workerCounts = args.filter((a, i) => /^\d+$/.test(a) && args[i - 1] !== "--copies").map(Number);
const counts = workerCounts.length ? workerCounts : [1, 5, 10];
const limits: Record<string, string> = free ? { LLM_MIN_INTERVAL_MS: "4000", GROQ_MIN_INTERVAL_MS: "2000", GROQ_TPM: "8000" } : {};
const matchIds = Array.from({ length: copies }, (_, k) => MATCHES.map((m) => `${m}~${k}`)).flat();

const results = [];
for (const n of counts) {
  const DB_PATH = `data/bench-${n}w${free ? "-free" : ""}.db`;
  const LOGS = `logs/bench/${n}w${free ? "-free" : ""}`;
  freshDb(DB_PATH);
  await rm(LOGS, { recursive: true, force: true }); // 429 counts come from these logs: start empty
  await resetQueues();
  const env = { ...MOCK_ENV, ...limits, DB_PATH };
  const workers = Array.from({ length: n }, (_, i) => startWorker(`b${i + 1}`, env, LOGS));
  await sleep(3000);
  const db = await openDb(DB_PATH);
  await enqueue(matchIds);
  const finished = await waitUntilDone(db, matchIds, 45 * 60_000);
  await stop(workers);

  const rows = (await db.execute(`SELECT (julianday(c.decided_at) - julianday(m.ingested_at)) * 86400 AS secs
    FROM candidates c JOIN pipeline_matches m ON m.match_id = c.match_id WHERE c.status = 'accepted' ORDER BY secs`)).rows.map((r) => Number(r.secs));
  const span = Number((await db.execute(`SELECT (julianday((SELECT MAX(decided_at) FROM candidates)) - julianday((SELECT MIN(ingested_at) FROM pipeline_matches))) * 86400 AS s`)).rows[0]!.s);
  const calls = (await db.execute(`SELECT stage, COUNT(*) n FROM llm_calls GROUP BY stage`)).rows.map((r) => `${r.stage}=${r.n}`).join(" ");
  const facts = Number((await db.execute(`SELECT COUNT(*) n FROM facts`)).rows[0]!.n);
  // Rate-limiter proof: the busiest 60-second window per provider (chat calls; embeddings are not paced).
  const callRows = (await db.execute(`SELECT provider, created_at, input_tokens + output_tokens + thinking_tokens AS tok FROM llm_calls WHERE stage != 'embed' ORDER BY created_at`)).rows;
  const peak60s: Record<string, { calls: number; tokens: number }> = {};
  for (const p of ["main", "groq"]) {
    const xs = callRows.filter((r) => r.provider === p).map((r) => ({ t: Date.parse(String(r.created_at)), tok: Number(r.tok) }));
    let best = { calls: 0, tokens: 0 }, j = 0, tok = 0;
    for (let i = 0; i < xs.length; i++) {
      tok += xs[i]!.tok;
      while (xs[i]!.t - xs[j]!.t >= 60_000) tok -= xs[j++]!.tok;
      best = { calls: Math.max(best.calls, i - j + 1), tokens: Math.max(best.tokens, tok) };
    }
    peak60s[p] = best;
  }
  let retries429 = 0;
  for (let i = 1; i <= n; i++) retries429 += ((await readFile(`${LOGS}/b${i}.log`, "utf8").catch(() => "")).match(/HTTP 429/g) ?? []).length;
  db.close();

  const r = {
    workers: n, finished, matches: matchIds.length, facts, questionsStored: rows.length, seconds: Math.round(span),
    questionsPerMin: Math.round((rows.length / (span / 60)) * 10) / 10,
    scorecardToStoredSec: { p50: pct(rows, 0.5), p95: pct(rows, 0.95), max: Math.round(rows.at(-1) ?? 0) },
    retries429, calls, peak60s,
  };
  console.log(`MOCK LLM | ${n} worker(s)${free ? " | FREE-TIER LIMITS" : ""}: ${r.questionsStored} questions in ${r.seconds} s = ${r.questionsPerMin} q/min; scorecard->stored p50 ${r.scorecardToStoredSec.p50} s, p95 ${r.scorecardToStoredSec.p95} s; 429 retries ${retries429}; busiest minute: gemini ${peak60s.main!.calls} calls, groq ${peak60s.groq!.calls} calls / ${peak60s.groq!.tokens} tokens`);
  results.push(r);
}

await closeQueues();
await mkdir("metrics", { recursive: true });
const file = `metrics/bench-queue-${free ? "free-" : ""}${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
await writeFile(file, JSON.stringify({
  llm: "MOCK (src/llm/mock.ts): not real model latency or quality",
  limits: free ? "free tier: Gemini 1 call / 4 s, Groq 1 call / 2 s and 8,000 tokens/min" : "paid-tier-like: 1 call / 60 ms per provider (~1,000/min)",
  mockMediansMs: { extract: 9200, write5: 3500, check: 1200, embed: 400 }, mock429Rate: 0.05, mockFlakyRate: 0.05,
  workload: `${MATCHES.length} cached matches x ${copies} copies, enqueued at once`,
  results,
}, null, 2) + "\n");
console.log(`Saved ${file}`);
process.exit(0);

function pct(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]! * 10) / 10;
}
