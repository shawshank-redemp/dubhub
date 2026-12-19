import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, rmSync } from "node:fs";
import { jobId, queue } from "./queues.js";

// Shared by the crash test and the throughput benchmark: start worker processes and enqueue matches.

/** The three cached matches (India vs SL, SA W vs India W, J&K vs Mumbai). */
export const MATCHES = [
  "09dba477-11e4-436f-888a-f50d835de2be",
  "2a855e06-1797-4c04-a14b-547b29b7f96d",
  "c01bee15-ee17-456a-bf86-f90fccff1422",
];

/** Settings every mock run uses. Limits are paid-tier-like (about 1,000 requests/min per provider)
 *  unless the caller overrides them; MOCK_SPEED=1 keeps the measured latencies. */
export const MOCK_ENV: Record<string, string> = {
  LLM_MOCK: "1",
  LLM_QUIET: "1",
  WORKER_QUIET: "1",
  LLM_MIN_INTERVAL_MS: "60",
  GROQ_MIN_INTERVAL_MS: "60",
  GROQ_TPM: "1000000",
};

export function freshDb(path: string): void {
  for (const suffix of ["", "-shm", "-wal"]) rmSync(path + suffix, { force: true });
}

/** A worker as a real OS process (node + tsx loader, no npx wrapper, so kill -9 hits the worker itself). */
export function startWorker(name: string, env: Record<string, string>, logDir: string): ChildProcess {
  mkdirSync(logDir, { recursive: true });
  const child = spawn(process.execPath, ["--import", "tsx", "src/queue/worker.ts"], {
    env: { ...process.env, ...env, WORKER_NAME: name },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = createWriteStream(`${logDir}/${name}.log`, { flags: "a" });
  child.stdout!.pipe(log);
  child.stderr!.pipe(log);
  return child;
}

export async function enqueue(matchIds: string[]): Promise<void> {
  for (const matchId of matchIds) await queue("ingest").add("ingest", { matchId }, { jobId: jobId("ingest", matchId, Date.now()) });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function stop(children: ChildProcess[]): Promise<void> {
  return Promise.all(children.map((c) => new Promise<void>((resolve) => {
    if (c.exitCode !== null || c.signalCode !== null) return resolve();
    c.once("exit", () => resolve());
    c.kill("SIGTERM");
  }))).then(() => undefined);
}
