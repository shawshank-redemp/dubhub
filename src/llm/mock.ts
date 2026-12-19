// A local stand-in for the LLM and embedding APIs (LLM_MOCK=1), for crash and throughput tests.
// Free-tier limits (Groq 100 requests/day) make real load tests impossible; this keeps every other part
// of the pipeline real (queues, workers, DB, checks, rate limiter) and fakes only the HTTP call.
//
// What it does, per stage (told apart by the system prompt):
//   extract  -> one fact per scorecard line it can use, quoting that line exactly (passes the snippet check)
//   write    -> "Which player ...?" with the player named in the evidence as the answer and 3 other players
//               of the same role as wrong options (passes format + option checks)
//   check    -> marks as correct every option that appears in the evidence lines (it never sees the key)
//   embed    -> a random unit vector (so mock questions are never duplicates of each other)
// Realism knobs (env): latency is lognormal around a median per stage, MOCK_429_RATE of calls fail with a
// 429 "try again in Ns", MOCK_FLAKY_RATE of checks say "ambiguous" and of writes return a bad item
// (to exercise rejects and the one retry).
//
// Default medians are from real calls in this project's logs, API time only:
//   extraction (gemini-2.5-flash, ~4k output tokens): median 9.2 s over 8 calls
//   single-question write (gemini-2.5-flash): 0.7-1.0 s when not waiting on pacing; a batch of 5 is
//     assumed ~3.5 s (5x the output tokens)
//   check (groq gpt-oss-120b, ~400 output tokens): assumed 1.2 s (the logged ~11 s was mostly pacing)
//   embedding: assumed 0.4 s

import OpenAI from "openai";
import type { Provider } from "./client.js";

const num = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const MEDIAN_MS = {
  extract: num("MOCK_EXTRACT_MS", 9200),
  write: num("MOCK_WRITE_MS", 3500),
  check: num("MOCK_CHECK_MS", 1200),
  embed: num("MOCK_EMBED_MS", 400),
  other: 1000,
};
const SIGMA = 0.35; // lognormal spread: p95 is about 1.8x the median

function latency(median: number): number {
  // Box-Muller normal -> lognormal around the median.
  const z = Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
  return Math.round(median * Math.exp(SIGMA * z) * num("MOCK_SPEED", 1));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tokens = (s: string) => Math.ceil(s.length / 4);

function maybe429(): void {
  if (Math.random() < num("MOCK_429_RATE", 0.05)) {
    const secs = (0.5 + Math.random() * 2).toFixed(2);
    throw new OpenAI.APIError(429, { message: "mock rate limit" }, `429 Rate limit reached (mock). Please try again in ${secs}s.`, new Headers());
  }
}
const flaky = () => Math.random() < num("MOCK_FLAKY_RATE", 0.05);

type ChatArgs = { messages: { role: string; content: string }[] };

export function mockClient(provider: Provider) {
  return {
    chat: {
      completions: {
        async create(args: ChatArgs) {
          const system = args.messages.find((m) => m.role === "system")?.content ?? "";
          const user = args.messages.find((m) => m.role === "user")?.content ?? "";
          const stage = system.startsWith("You extract") ? "extract" : system.startsWith("You write") ? "write" : system.startsWith("You check") ? "check" : "other";
          await sleep(latency(MEDIAN_MS[stage]));
          maybe429();
          const reply = stage === "extract" ? extract(user) : stage === "write" ? write(user) : stage === "check" ? check(user) : {};
          const content = JSON.stringify(reply);
          const thinking = provider === "main" ? Math.ceil(tokens(content) * 0.3) : 0;
          const prompt_tokens = tokens(system + user), completion_tokens = tokens(content);
          return {
            choices: [{ message: { role: "assistant", content } }],
            usage: { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens + thinking },
          };
        },
      },
    },
    embeddings: {
      async create(args: { input: string[] }) {
        await sleep(latency(MEDIAN_MS.embed));
        maybe429();
        return { data: args.input.map((_, index) => ({ index, embedding: randomUnit(64) })) };
      },
    },
  };
}

// ── extract: one fact per usable scorecard line ──
const RANKING_WORDS = /\b(top scorer|top-scorer|best|worst|most|highest|lowest|fewest|least|only|shared|tied?)\b/i;
function extract(user: string) {
  const lines = user.split("\n").map((l) => l.trim()).filter((l) => /^(RESULT|TOSS|RANK|BAT|BOWL) /.test(l) || /^(RESULT|TOSS):/.test(l));
  const facts = lines
    .filter((l) => l.startsWith("RANK") || !RANKING_WORDS.test(l)) // only RANK lines may carry ranking words
    .filter((l) => !/^BAT .*? [0-9] off/.test(l)) // skip single-digit scores, as the real prompt asks
    .slice(0, 20)
    .map((line) => ({ statement: line.replace(/^[A-Z]+ [^:]*: /, "").replace(/^[A-Z]+: /, ""), sourceSnippets: [line] }));
  return { facts };
}

// ── write: the player named in the evidence is the answer ──
function write(user: string) {
  const batted = namesAfter(user, "batted:"), bowled = namesAfter(user, "bowled:");
  const teams = [...new Set([...user.matchAll(/^(.+?) batted:/gm)].map((m) => m[1]!.trim()))];
  const blocks = user.split("### Fact ").slice(1);
  const questions = blocks.map((b) => {
    const id = b.split("\n")[0]!.trim();
    const evidence = b.split("Evidence lines:")[1] ?? "";
    const isBowling = /^BOWL /m.test(evidence);
    const pool = isBowling ? bowled : batted;
    const answer = [...batted, ...bowled].sort((a, c) => c.length - a.length).find((n) => evidence.includes(n));
    if (!answer) {
      // A team fact (result, toss): a two-way question, which becomes a Lifeline-only fact.
      const team = teams.find((t) => evidence.includes(t)) ?? teams[0] ?? "Team A";
      const other = teams.find((t) => t !== team) ?? "Team B";
      return { id, question: `[mock] Which team does this line describe: "${evidence.trim().replace(team, "___")}"?`, coreQuestion: `[mock] team: ${evidence.trim()}`, answerRole: "team", correctAnswer: team, wrongAnswers: [other, "No result", "Tie"] };
    }
    const wrong = pool.filter((n) => n !== answer && !evidence.includes(n)).slice(0, 3);
    if (flaky()) wrong[2] = wrong[0]!; // a bad item: repeated option -> bad_format -> retried
    return {
      id, question: `[mock] Which player does this line describe: "${evidence.trim().replace(answer, "___")}"?`,
      coreQuestion: `[mock] ${evidence.trim().replace(answer, "___")}`, answerRole: isBowling ? "bowler" : "batter", correctAnswer: answer, wrongAnswers: wrong,
    };
  });
  return { questions };
}

// ── check: options found in the evidence are correct ──
function check(user: string) {
  const evidence = user.split("Evidence lines:")[1]?.split("\n\nQuestion:")[0] ?? "";
  const options = [...(user.split("Options:")[1] ?? "").matchAll(/^(\d)\. (.+)$/gm)].map((m) => ({ i: Number(m[1]), text: m[2]!.trim() }));
  const correct = options.filter((o) => evidence.includes(o.text)).map((o) => o.i);
  if (flaky()) return { reasoning: "mock: unsure", premiseTrue: false, correctOptions: [] };
  return { reasoning: `mock: options found in the evidence: ${correct.join(",")}`, premiseTrue: true, correctOptions: correct };
}

function namesAfter(text: string, marker: string): string[] {
  return [...text.matchAll(new RegExp(`${marker} (.+)$`, "gm"))].flatMap((m) => m[1]!.split(",").map((n) => n.trim())).filter(Boolean);
}

function randomUnit(n: number): number[] {
  const v = Array.from({ length: n }, () => Math.random() - 0.5);
  const norm = Math.hypot(...v);
  return v.map((x) => x / norm);
}
