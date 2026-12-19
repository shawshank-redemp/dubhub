import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import OpenAI from "openai";
import type { z } from "zod";
import { llmEnv } from "../env.js";

// A thin wrapper around the openai SDK, pointed at any OpenAI-compatible endpoint
// (Gemini by default). It does three things:
//   1. asks for JSON and validates it with the Zod schema the caller passes in,
//   2. logs input/output tokens for every call,
//   3. keeps running totals so a run can report what it cost.
// Replies that are not valid JSON or fail the schema are saved to logs/failed/
// so we can see what the model actually returned.
// Retries on 429 / 5xx come from the SDK itself (maxRetries, with backoff that
// honours the provider's retry-after header). A real rate limiter comes in a later phase.

export type Usage = {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  // Thinking models (e.g. Gemini 2.5) bill hidden reasoning tokens as output.
  // Some providers report them in completion_tokens, some only in total_tokens,
  // so we compute: total - input - output.
  thinkingTokens: number;
};

const totals: Usage = { calls: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0 };

let client: OpenAI | undefined;
function getClient(): { client: OpenAI; model: string } {
  const env = llmEnv();
  client ??= new OpenAI({ baseURL: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY, maxRetries: 3 });
  return { client, model: env.LLM_MODEL };
}

type CallJsonArgs<T extends z.ZodTypeAny> = {
  label: string; // shown in logs, e.g. "extractFacts"
  system: string;
  user: string;
  schema: T;
  // Required so every caller chooses on purpose:
  // ~0 for extraction and checking (consistent runs), ~0.7 for question writing (variety).
  temperature: number;
};

const FAILED_DIR = "logs/failed";

/** One LLM call that must return JSON matching `schema`. Throws if it doesn't. */
export async function callJson<T extends z.ZodTypeAny>({ label, system, user, schema, temperature }: CallJsonArgs<T>): Promise<z.infer<T>> {
  const { client, model } = getClient();
  const started = Date.now();

  const res = await client.chat.completions.create({
    model,
    temperature,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  });

  logUsage(label, res.usage, Date.now() - started);

  const text = res.choices[0]?.message?.content ?? "";
  let json: unknown;
  try {
    json = JSON.parse(stripFences(text));
  } catch {
    const file = await saveFailed(label, { error: "invalid JSON", system, user, reply: text });
    throw new Error(`[llm] ${label}: reply was not valid JSON (saved ${file})`);
  }

  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    const file = await saveFailed(label, { error: "schema", issues, system, user, reply: json });
    throw new Error(`[llm] ${label}: reply failed schema: ${issues} (saved ${file})`);
  }
  return parsed.data;
}

/** Running totals since the process started. */
export function getUsage(): Usage {
  return { ...totals };
}

function logUsage(label: string, usage: OpenAI.CompletionUsage | undefined, ms: number): void {
  const input = usage?.prompt_tokens ?? 0;
  const output = usage?.completion_tokens ?? 0;
  const thinking = Math.max(0, (usage?.total_tokens ?? 0) - input - output);

  totals.calls += 1;
  totals.inputTokens += input;
  totals.outputTokens += output;
  totals.thinkingTokens += thinking;

  console.log(`[llm] ${label}: in=${input} out=${output} thinking=${thinking} (${ms} ms)`);
}

async function saveFailed(label: string, record: Record<string, unknown>): Promise<string> {
  await mkdir(FAILED_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(FAILED_DIR, `${label.replace(/[^\w.-]/g, "_")}-${stamp}.json`);
  await writeFile(file, JSON.stringify(record, null, 2));
  return file;
}

// Some models wrap JSON in ```json fences even in JSON mode.
function stripFences(text: string): string {
  return text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
}
