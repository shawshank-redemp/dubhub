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
// Rate limits: free tiers allow few requests per minute (Gemini free: 15/min), so chat calls are
// spaced LLM_MIN_INTERVAL_MS apart, and a 429 waits as long as the provider asks (its "retry in Ns")
// before retrying. The SDK's own retries are off: their few-second backoff is far shorter than the
// ~55 s a free-tier 429 asks for. A shared, per-provider rate limiter comes in a later phase.
//
// Errors are typed so callers can tell "the API failed" (LlmApiError: stop, never count it as a
// verdict) from "the model replied with something unusable" (LlmReplyError).

export type Usage = {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  // Thinking models (e.g. Gemini 2.5) bill hidden reasoning tokens as output.
  // Some providers report them in completion_tokens, some only in total_tokens,
  // so we compute: total - input - output.
  thinkingTokens: number;
  embeddingCalls: number; // Gemini's embeddings endpoint reports no token usage, so we count calls
};

const totals: Usage = { calls: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, embeddingCalls: 0 };

/** The provider call failed (HTTP error, quota, network). Not a judgement on the content. */
export class LlmApiError extends Error {}
/** The model answered, but not with valid JSON matching the schema. */
export class LlmReplyError extends Error {}

const MAX_TRIES = 4;
// A 429 asking for hours (seen: 15,620 s) means a daily quota, not a per-minute one: fail fast instead of sleeping.
const MAX_WAIT_MS = 120_000;
let nextCallAt = 0;

let client: OpenAI | undefined;
function getClient(): { client: OpenAI; env: ReturnType<typeof llmEnv> } {
  const env = llmEnv();
  client ??= new OpenAI({ baseURL: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY, maxRetries: 0 });
  return { client, env };
}

/** Space calls out, and on 429 / 5xx wait (as long as the provider asks) and retry. */
async function withRateLimit<R>(label: string, paced: boolean, fn: () => Promise<R>): Promise<R> {
  const { env } = getClient();
  for (let tryNo = 1; ; tryNo++) {
    if (paced) {
      const wait = nextCallAt - Date.now();
      if (wait > 0) await sleep(wait);
      nextCallAt = Date.now() + env.LLM_MIN_INTERVAL_MS;
    }
    try {
      return await fn();
    } catch (err) {
      const status = err instanceof OpenAI.APIError ? err.status : undefined;
      const retryable = status === 429 || (status !== undefined && status >= 500);
      if (!retryable || tryNo >= MAX_TRIES) {
        throw new LlmApiError(`[llm] ${label}: API error after ${tryNo} tries: ${(err as Error).message.slice(0, 300)}`);
      }
      const waitMs = retryDelayMs(err) ?? 2 ** tryNo * 5000;
      if (waitMs > MAX_WAIT_MS) {
        throw new LlmApiError(
          `[llm] ${label}: HTTP ${status}, provider asks to wait ${(waitMs / 1000).toFixed(0)} s (daily quota?); not waiting that long. ` +
            (err as Error).message.slice(0, 400),
        );
      }
      console.log(`[llm] ${label}: HTTP ${status}, waiting ${(waitMs / 1000).toFixed(0)} s (try ${tryNo}/${MAX_TRIES})`);
      await sleep(waitMs);
    }
  }
}

// Gemini puts the wait in the message: "Please retry in 55.01s" / "retryDelay":"55s".
function retryDelayMs(err: unknown): number | undefined {
  const m = String((err as Error).message).match(/retry in ([\d.]+)s|"retryDelay":\s*"(\d+)s"/);
  const secs = m ? Number(m[1] ?? m[2]) : NaN;
  return Number.isFinite(secs) ? Math.ceil(secs * 1000) + 1000 : undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The model the correctness checker uses (LLM_CHECKER_MODEL, else LLM_MODEL). */
export function checkerModel(): string {
  const env = llmEnv();
  return env.LLM_CHECKER_MODEL || env.LLM_MODEL;
}

/** The model the difficulty rating uses (LLM_DIFFICULTY_MODEL, else LLM_MODEL). */
export function difficultyModel(): string {
  const env = llmEnv();
  return env.LLM_DIFFICULTY_MODEL || env.LLM_MODEL;
}

/** Embed texts with EMBEDDING_MODEL. Returns one vector per text, in order. */
export async function embed(texts: string[]): Promise<number[][]> {
  const { client, env } = getClient();
  // Embeddings have their own quota; not paced, but 429s still wait and retry.
  const res = await withRateLimit("embed", false, () => client.embeddings.create({ model: env.EMBEDDING_MODEL, input: texts }));
  totals.embeddingCalls += 1;
  return res.data.sort((a, b) => a.index - b.index).map((d) => d.embedding as number[]);
}

type CallJsonArgs<T extends z.ZodTypeAny> = {
  label: string; // shown in logs, e.g. "extractFacts"
  system: string;
  user: string;
  schema: T;
  // Required so every caller chooses on purpose:
  // ~0 for extraction and checking (consistent runs), ~0.7 for question writing (variety).
  temperature: number;
  model?: string; // defaults to LLM_MODEL
};

const FAILED_DIR = "logs/failed";

/** One LLM call that must return JSON matching `schema`. Throws if it doesn't. */
export async function callJson<T extends z.ZodTypeAny>({ label, system, user, schema, temperature, model }: CallJsonArgs<T>): Promise<z.infer<T>> {
  const { client, env } = getClient();
  const started = Date.now();

  const res = await withRateLimit(label, true, () =>
    client.chat.completions.create({
      model: model ?? env.LLM_MODEL,
      temperature,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  );

  logUsage(label, res.usage, Date.now() - started);

  const text = res.choices[0]?.message?.content ?? "";
  let json: unknown;
  try {
    json = JSON.parse(stripFences(text));
  } catch {
    const file = await saveFailed(label, { error: "invalid JSON", system, user, reply: text });
    throw new LlmReplyError(`[llm] ${label}: reply was not valid JSON (saved ${file})`);
  }

  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    const file = await saveFailed(label, { error: "schema", issues, system, user, reply: json });
    throw new LlmReplyError(`[llm] ${label}: reply failed schema: ${issues} (saved ${file})`);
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
