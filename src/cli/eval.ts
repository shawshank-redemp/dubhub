import { mkdir, readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { checkerModel, getUsage, LlmApiError } from "../llm/client.js";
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
const Golden = z.object({ items: z.array(Item) });

// Optional: `npm run eval -- <id> <id> ...` runs only those items (for quick prompt experiments).
const only = process.argv.slice(2);
const all = Golden.parse(JSON.parse(await readFile("eval/golden.json", "utf8"))).items;
const items = only.length ? all.filter((i) => only.includes(i.id)) : all;
const started = Date.now();
console.log(`Golden set: ${items.length} items, checker model: ${checkerModel()}\n`);

// got "error" = the API failed for this item. It is NOT a verdict and is left out of every rate.
type Result = { id: string; source: string; expected: "pass" | "reject"; errorKind?: string; got: "pass" | "reject" | "error"; reason?: string; explanation?: string; note: string };
const results: Result[] = [];

for (const item of items) {
  const base = { id: item.id, source: item.source, expected: item.expected, errorKind: item.errorKind, note: item.note };
  const format = checkFormat({ options: item.options, answerIndex: item.answerIndex });
  if (!format.ok) {
    results.push({ ...base, got: "reject", reason: format.reason, explanation: format.explanation });
  } else {
    try {
      const c = await checkCorrectness({ id: item.id, question: item.question, options: item.options as string[], answerIndex: item.answerIndex as number, evidence: item.evidence });
      results.push(c.ok ? { ...base, got: "pass", explanation: c.note } : { ...base, got: "reject", reason: c.reason, explanation: c.explanation });
    } catch (err) {
      if (err instanceof LlmApiError) results.push({ ...base, got: "error", explanation: (err as Error).message });
      // The checker replied but unusably: in the pipeline this rejects the question, so count it the same here.
      else results.push({ ...base, got: "reject", reason: "ambiguous", explanation: `checker reply unusable: ${(err as Error).message}` });
    }
  }
  const r = results.at(-1)!;
  const mark = r.got === "error" ? "ERR " : r.got === r.expected ? "ok  " : "MISS";
  console.log(`${mark} ${r.id.padEnd(18)} expected ${r.expected.padEnd(6)} got ${r.got}${r.reason ? ` (${r.reason})` : ""}`);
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
