import { mkdir, writeFile } from "node:fs/promises";
import { openDb } from "../db.js";
import { GROQ_120B_HIGH, PRICES, usd, USD_INR } from "../cost/prices.js";

// `npm run cost -- <name>=<db file> [<name>=<db file> ...] [--extract-from <name>=<db file>]`
// Tokens and cost per 100 stored questions for each run, from the llm_calls table (real calls only;
// mock calls are ignored). Each run should have its own database, so the table holds exactly one run.
// <db file>@<text> keeps only calls whose label contains <text> (e.g. one match of a multi-match file).
// --extract-from: add a row that takes every stage from the LAST run except extraction, which comes
// from the given database (extraction measured on its own with a different prompt).

type StageCost = { calls: number; input: number; output: number; thinking: number; usd: number; usdHigh: number };
type RunCost = { name: string; questions: number; stages: Record<string, StageCost> };

const args = process.argv.slice(2);
const swapAt = args.indexOf("--extract-from");
const swap = swapAt >= 0 ? args.splice(swapAt, 2)[1]! : null;
const runs: RunCost[] = [];
for (const a of args) runs.push(await load(a));
if (swap) {
  const base = runs.at(-1)!;
  const ex = await load(swap, true);
  // Extraction is per match: scale it to the base run's number of matches.
  const scale = base.stages.extractFacts ? base.stages.extractFacts.calls / ex.stages.extractFacts!.calls : 1;
  const scaled = Object.fromEntries(Object.entries(ex.stages.extractFacts!).map(([k, v]) => [k, v * scale])) as StageCost;
  runs.push({ name: `${base.name} + ${ex.name} extraction`, questions: base.questions, stages: { ...base.stages, extractFacts: scaled } });
}

const per100 = (r: RunCost, f: (s: StageCost) => number) => (Object.values(r.stages).reduce((t, s) => t + f(s), 0) / r.questions) * 100;
const table = runs.map((r) => ({
  run: r.name,
  questions: r.questions,
  calls: Math.round(per100(r, (s) => s.calls)),
  inputTokens: Math.round(per100(r, (s) => s.input)),
  outputTokens: Math.round(per100(r, (s) => s.output)),
  thinkingTokens: Math.round(per100(r, (s) => s.thinking)),
  usd: round(per100(r, (s) => s.usd), 4),
  inr: round(per100(r, (s) => s.usd) * USD_INR, 2),
  inrIfGroqHigher: round(per100(r, (s) => s.usdHigh) * USD_INR, 2),
}));
console.log("Per 100 stored questions (real calls only):");
console.table(table);
for (const r of runs) {
  console.log(`\n${r.name}: per stage, per 100 questions`);
  console.table(Object.fromEntries(Object.entries(r.stages).map(([k, s]) => [k, {
    calls: round((s.calls / r.questions) * 100, 1), input: Math.round((s.input / r.questions) * 100), output: Math.round((s.output / r.questions) * 100),
    thinking: Math.round((s.thinking / r.questions) * 100), inr: round((s.usd / r.questions) * 100 * USD_INR, 2),
  }])));
}

await mkdir("metrics", { recursive: true });
const file = `metrics/cost-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
await writeFile(file, JSON.stringify({ prices: PRICES, groq120bHigh: GROQ_120B_HIGH, usdInr: USD_INR, per100: table, runs }, null, 2) + "\n");
console.log(`\nSaved ${file}`);

async function load(arg: string, extractionOnly = false): Promise<RunCost> {
  const [name, spec] = arg.split("=") as [string, string];
  const [path, only] = spec.split("@") as [string, string | undefined];
  const db = await openDb(path);
  const questions = Number((await db.execute(`SELECT COUNT(*) n FROM questions`)).rows[0]!.n);
  const rows = (await db.execute(`SELECT stage, model, COUNT(*) calls, SUM(input_tokens) i, SUM(output_tokens) o, SUM(thinking_tokens) t
    FROM llm_calls WHERE mock = 0 AND label LIKE ? GROUP BY stage, model`, [`%${only ?? ""}%`])).rows;
  const stages: Record<string, StageCost> = {};
  for (const r of rows) {
    const s = (stages[String(r.stage)] ??= { calls: 0, input: 0, output: 0, thinking: 0, usd: 0, usdHigh: 0 });
    const [i, o, t, m] = [Number(r.i), Number(r.o), Number(r.t), String(r.model)];
    s.calls += Number(r.calls); s.input += i; s.output += o; s.thinking += t;
    s.usd += usd(m, i, o, t);
    s.usdHigh += usd(m, i, o, t, m === "openai/gpt-oss-120b" ? GROQ_120B_HIGH : PRICES[m]);
  }
  db.close();
  if (!questions && !extractionOnly) throw new Error(`${path}: no stored questions`);
  return { name, questions, stages };
}

function round(x: number, d: number): number {
  return Math.round(x * 10 ** d) / 10 ** d;
}
