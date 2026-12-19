import { openDb } from "../db.js";
import { queueCounts, waitUntilDone } from "../queue/progress.js";
import { closeQueues, jobId, queue } from "../queue/queues.js";

// `npm run queue -- add <matchId> [...]`  enqueue matches (re-adding a finished match is safe: it finds no work)
// `npm run queue -- status`                job counts per stage and fact outcomes per match
// `npm run queue -- wait <matchId> [...]`  block until those matches are fully processed (exit 1 on timeout)

const [cmd, ...ids] = process.argv.slice(2);
if (cmd === "add" && ids.length) {
  for (const matchId of ids) {
    // A unique ingest id per request, so a re-run is really enqueued; idempotency is the database's job.
    await queue("ingest").add("ingest", { matchId }, { jobId: jobId("ingest", matchId, Date.now()) });
    console.log(`queued ${matchId}`);
  }
} else if (cmd === "status") {
  console.table(await queueCounts());
  const db = await openDb();
  const rs = await db.execute(`SELECT match_id, outcome, COUNT(*) n FROM facts WHERE match_id IN (SELECT match_id FROM pipeline_matches) GROUP BY match_id, outcome ORDER BY match_id`);
  console.table(rs.rows.map((r) => ({ match: String(r.match_id).slice(0, 12), outcome: r.outcome, facts: Number(r.n) })));
  db.close();
} else if (cmd === "wait" && ids.length) {
  const db = await openDb();
  const ok = await waitUntilDone(db, ids, Number(process.env.WAIT_TIMEOUT_MS ?? 6 * 3600_000));
  console.log(ok ? "done" : "timed out");
  db.close();
  await closeQueues();
  process.exit(ok ? 0 : 1);
} else {
  console.log("usage: npm run queue -- add <matchId> [...] | status | wait <matchId> [...]");
}
await closeQueues();
process.exit(0);
