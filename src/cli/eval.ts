import { mkdir, readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { checkerModel, checkerProvider, getUsage, LlmApiError } from "../llm/client.js";
import { getScorecard } from "../ingest/cricket.js";
import { parseScorecard, playersByTeam, scorecardToText } from "../ingest/scorecard.js";
import { checkCorrectness } from "../pipeline/checks/correctness.js";
import { checkFormat } from "../pipeline/checks/format.js";

// Runs check 1 (format) and check 2 (correctness) on eval/golden.json and reports:
//   errors caught / total, false rejections / total good, and every miss with the checker's reasoning.
// The duplicate check is not part of this eval (it needs a bank, not single items).

const Item = z.object({
  id: z.string(),
  source: z.string(),
  expected: z.enum(["pass", "reject"]),
  errorKind: z.string().optional(),
  question: z.string(),
  options: z.unknown(),
  answerIndex: z.unknown(),
  evidence: z.array(z.string()),
  note: z.string(),
});
const Golden = z.object({ matchId: z.string(), items: z.array(Item) });

// Optional: `npm run eval -- <id> <id> ...` runs only those items (for quick prompt experiments).
const only = process.argv.slice(2);
const golden = Golden.parse(JSON.parse(await readFile("eval/golden.json", "utf8")));
const all = golden.items;
// Trusted match context, built the same way as in the pipeline (scorecard is read from the disk cache).
const sc = parseScorecard(await getScorecard(golden.matchId));
const ctx = { header: scorecardToText(sc).header, players: playersByTeam(sc) };
const items = only.length ? all.filter((i) => only.includes(i.id)) : all;
const started = Date.now();
console.log(`Golden set: ${items.length} items, checker: ${checkerProvider()} ${checkerModel()}, 1 question per call\n`);

// got "error" = the API failed for this item. It is NOT a verdict and is left out of every rate.
type Result = { id: string; source: string; expected: "pass" | "reject"; errorKind?: string; got: "pass" | "reject" | "error"; reason?: string; explanation?: string; note: string };
// Check 1 (format) for every item; items that pass go to the checker, one call each.
const results: Result[] = [];
const resultById = new Map<string, Result>();
for (const item of items) {
  const format = checkFormat({ options: item.options, answerIndex: item.answerIndex });
  if (!format.ok) {
    resultById.set(item.id, { ...base(item), got: "reject", reason: format.reason, explanation: format.explanation });
    continue;
  }
  try {
    const c = await checkCorrectness({ id: item.id, question: item.question, options: item.options as string[], answerIndex: item.answerIndex as number, evidence: item.evidence }, ctx);
    // An unusable reply rejects the question in the pipeline, so it counts the same here.
    resultById.set(item.id, "unusable" in c ? { ...base(item), got: "reject", reason: "ambiguous", explanation: `checker reply unusable: ${c.unusable}` }
      : c.ok ? { ...base(item), got: "pass", explanation: c.note } : { ...base(item), got: "reject", reason: c.reason, explanation: c.explanation });
  } catch (err) {
    // API failure: not a verdict.
    if (!(err instanceof LlmApiError)) throw err;
    resultById.set(item.id, { ...base(item), got: "error", explanation: err.message });
  }
}
for (const item of items) {
  const r = resultById.get(item.id)!;
  results.push(r);
  const mark = r.got === "error" ? "ERR " : r.got === r.expected ? "ok  " : "MISS";
  console.log(`${mark} ${r.id.padEnd(18)} expected ${r.expected.padEnd(6)} got ${r.got}${r.reason ? ` (${r.reason})` : ""}`);
}

function base(item: (typeof items)[number]) {
  return { id: item.id, source: item.source, expected: item.expected, errorKind: item.errorKind, note: item.note };
}

// Report.
const apiErrors = results.filter((r) => r.got === "error");
const scored = results.filter((r) => r.got !== "error");
const errors = scored.filter((r) => r.expected === "reject");
const good = scored.filter((r) => r.expected === "pass");
const caught = errors.filter((r) => r.got === "reject");
const missed = errors.filter((r) => r.got === "pass");
const falseRejects = good.filter((r) => r.got === "reject");
const bySource = (rs: Result[]) => Object.fromEntries([...new Set(rs.map((r) => r.source))].map((s) => [s, `${rs.filter((r) => r.source === s && r.got === r.expected).length}/${rs.filter((r) => r.source === s).length}`]));
const u = getUsage();

const report = {
  at: new Date().toISOString(),
  checkerModel: checkerModel(),
  checkerProvider: checkerProvider(),
  batchSize: 1,
  trustedContext: true,
  items: results.length,
  apiErrors: apiErrors.length, // excluded from all rates below
  errorsCaught: caught.length,
  errorsTotal: errors.length,
  falseRejections: falseRejects.length,
  goodTotal: good.length,
  correctBySource: { errors: bySource(errors), good: bySource(good) },
  missed: missed.map(({ id, errorKind, note, explanation }) => ({ id, errorKind, note, checkerSaid: explanation })),
  falseRejected: falseRejects.map(({ id, reason, note, explanation }) => ({ id, reason, note, checkerSaid: explanation })),
  llmCalls: u.calls, inputTokens: u.inputTokens, outputTokens: u.outputTokens,
  seconds: (Date.now() - started) / 1000,
};
await mkdir("metrics", { recursive: true });
const file = `metrics/eval-${only.length ? "subset-" : ""}${report.at.replace(/[:.]/g, "-")}.json`;
await writeFile(file, JSON.stringify({ ...report, results }, null, 2) + "\n");

console.log(`\n──────── eval ────────`);
if (apiErrors.length) console.log(`!! ${apiErrors.length} items hit API errors and are EXCLUDED from the numbers below: ${apiErrors.map((r) => r.id).join(", ")}`);
console.log(`Errors caught:     ${caught.length}/${errors.length}   ${JSON.stringify(report.correctBySource.errors)}`);
console.log(`False rejections:  ${falseRejects.length}/${good.length}   (good passed: ${JSON.stringify(report.correctBySource.good)})`);
for (const m of missed) console.log(`\nMISSED ${m.id} [${m.errorKind}] ${m.note}\n   checker: ${m.explanation}`);
for (const f of falseRejects) console.log(`\nFALSE REJECT ${f.id} (${f.reason}) ${f.note}\n   checker: ${f.explanation}`);
console.log(`\nTokens: in=${u.inputTokens} out=${u.outputTokens} over ${u.calls} calls, ${report.seconds.toFixed(1)} s. Saved ${file}`);
