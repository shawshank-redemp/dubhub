import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import OpenAI from "openai";
import type { z } from "zod";
import { llmEnv } from "../env.js";
import { mockClient } from "./mock.js";

// A thin wrapper around the openai SDK, pointed at OpenAI-compatible endpoints: the "main" provider
// (LLM_BASE_URL, Gemini by default) and optionally "groq". It does three things:
//   1. asks for JSON and validates it with the Zod schema the caller passes in,
//   2. logs input/output tokens for every call,
//   3. keeps running totals so a run can report what it cost.
// Replies that are not valid JSON or fail the schema are saved to logs/failed/
// so we can see what the model actually returned.
// Rate limits: free tiers allow few requests per minute (Gemini free: 15/min), so chat calls are
// spaced per provider: main by LLM_MIN_INTERVAL_MS; groq by tokens (a call that used N tokens is
// followed by a wait of N / GROQ_TPM minutes, because Groq's free limit is tokens per minute).
// A 429 waits as long as the provider asks (its "retry in Ns" / retry-after) before retrying. The SDK's own retries are off: their few-second backoff is far shorter than the
// ~55 s a free-tier 429 asks for.
// The pacer is pluggable: in one process it is an in-memory "next call at" per provider; queue workers
// install a Redis-backed pacer (src/queue/pacer.ts) so every worker process shares one limit per provider.
// LLM_MOCK=1 swaps the HTTP client for a local fake (src/llm/mock.ts) for load and crash tests.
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
  embeddingTexts: number; //   and texts (for cost: tokens are estimated from the text length)
  retries429: number;
  byProvider: Record<string, { calls: number; inputTokens: number; outputTokens: number }>;
  apiMsByStage: Record<string, number[]>; // API time only, pacing waits excluded
};

const totals: Usage = { calls: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, embeddingCalls: 0, embeddingTexts: 0, retries429: 0, byProvider: {}, apiMsByStage: {} };

/** One call's usage, for listeners (queue workers store it in the llm_calls table). */
export type CallRecord = { stage: string; label: string; provider: Provider; model: string; input: number; output: number; thinking: number; apiMs: number; mock: boolean };
let usageListener: ((r: CallRecord) => Promise<void>) | null = null;
export function setUsageListener(fn: (r: CallRecord) => Promise<void>): void {
  usageListener = fn;
}

/** "writeQuestion:abc-f3+4-q1" -> "writeQuestion". */
const stageOf = (label: string) => label.split(":")[0]!;

/** The provider call failed (HTTP error, quota, network). Not a judgement on the content. */
export class LlmApiError extends Error {}
/** The model answered, but not with valid JSON matching the schema. */
export class LlmReplyError extends Error {}

const MAX_TRIES = 4;
// A 429 asking for hours (seen: 15,620 s) means a daily quota, not a per-minute one: fail fast instead of sleeping.
// LLM_MAX_WAIT_MS raises the limit for long background runs: Groq's 100 requests/day refills gradually and
// asks for about 14 min per request once it is used up, which is worth waiting for; Gemini's daily reset is not.
const MAX_WAIT_MS = Number(process.env.LLM_MAX_WAIT_MS ?? 120_000);
export type Provider = "main" | "groq";
const clients: Partial<Record<Provider, OpenAI>> = {};

/** Spaces calls per provider. wait(): reserve the next slot (sleeping until it), then hold the provider for
 *  intervalMs. push(): keep the provider closed for at least ms from now (a 429's retry-after).
 *  charge(): add ms to the provider's queue (token budgets). Charges add up, so calls that finish together
 *  are all paid for; with push (max) concurrent calls would share one wait and overshoot the budget. */
export type Pacer = {
  wait(provider: Provider, intervalMs: number): Promise<void>;
  push(provider: Provider, ms: number): Promise<void>;
  charge(provider: Provider, ms: number): Promise<void>;
};

const nextCallAt: Record<Provider, number> = { main: 0, groq: 0 };
const localPacer: Pacer = {
  async wait(provider, intervalMs) {
    const slot = Math.max(Date.now(), nextCallAt[provider]);
    nextCallAt[provider] = slot + intervalMs;
    if (slot > Date.now()) await sleep(slot - Date.now());
  },
  async push(provider, ms) {
    nextCallAt[provider] = Math.max(nextCallAt[provider], Date.now() + ms);
  },
  async charge(provider, ms) {
    nextCallAt[provider] = Math.max(nextCallAt[provider], Date.now()) + ms;
  },
};
let pacer: Pacer = localPacer;
export function setPacer(p: Pacer): void {
  pacer = p;
}

function getClient(provider: Provider = "main"): { client: OpenAI; env: ReturnType<typeof llmEnv> } {
  const env = llmEnv();
  if (provider === "groq" && !env.GROQ_API_KEY) throw new Error("GROQ_API_KEY is missing (needed for provider groq)");
  clients[provider] ??= process.env.LLM_MOCK === "1"
    ? (mockClient(provider) as unknown as OpenAI)
    : provider === "groq"
      ? new OpenAI({ baseURL: env.GROQ_BASE_URL, apiKey: env.GROQ_API_KEY, maxRetries: 0 })
      : new OpenAI({ baseURL: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY, maxRetries: 0 });
  return { client: clients[provider]!, env };
}

/** Space calls out (per provider), and on 429 / 5xx wait (as long as the provider asks) and retry.
 *  Returns the result and how long the API call itself took (pacing waits excluded). */
async function withRateLimit<R>(label: string, provider: Provider | null, fn: () => Promise<R>, groqTokenEstimate = 0): Promise<{ result: R; apiMs: number }> {
  const { env } = getClient(provider ?? "main");
  // Groq: the slot also books the call's estimated tokens, so jobs that reserve slots before any call has
  // finished (many workers starting together) can't book more than the token budget.
  const groqMs = Math.max(env.GROQ_MIN_INTERVAL_MS, Math.ceil((groqTokenEstimate / env.GROQ_TPM) * 60_000));
  for (let tryNo = 1; ; tryNo++) {
    if (provider) await pacer.wait(provider, provider === "groq" ? groqMs : env.LLM_MIN_INTERVAL_MS);
    const started = Date.now();
    try {
      const result = await fn();
      return { result, apiMs: Date.now() - started };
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
      totals.retries429 += status === 429 ? 1 : 0;
      console.log(`[llm] ${label}: HTTP ${status}, waiting ${(waitMs / 1000).toFixed(1)} s (try ${tryNo}/${MAX_TRIES})`);
      // A 429 is about the provider, not this call: close the provider for everyone sharing the pacer.
      if (provider && status === 429) await pacer.push(provider, waitMs);
      else await sleep(waitMs);
    }
  }
}

// How long the provider asks us to wait. A retry-after header if present; otherwise from the message:
// Gemini "Please retry in 55.01s" / "retryDelay":"55s"; Groq "Please try again in 7.66s" / "in 14m24s".
export function retryDelayMs(err: unknown): number | undefined {
  const header = (err as { headers?: Headers }).headers?.get?.("retry-after");
  if (header && Number.isFinite(Number(header))) return Math.ceil(Number(header) * 1000) + 1000;
  const msg = String((err as Error).message);
  const m = msg.match(/retry in ([\d.]+)s|"retryDelay":\s*"(\d+)s"|try again in (?:(\d+)m)?([\d.]+)s/);
  if (!m) return undefined;
  const secs = m[1] ?? m[2] ? Number(m[1] ?? m[2]) : Number(m[3] ?? 0) * 60 + Number(m[4]);
  return Number.isFinite(secs) ? Math.ceil(secs * 1000) + 1000 : undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The model the correctness checker uses (LLM_CHECKER_MODEL, else LLM_MODEL). */
export function checkerModel(): string {
  const env = llmEnv();
  return env.LLM_CHECKER_MODEL || env.LLM_MODEL;
}

/** The provider the correctness checker runs on. */
export function checkerProvider(): Provider {
  return llmEnv().LLM_CHECKER_PROVIDER;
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
  const { result: res, apiMs } = await withRateLimit("embed", null, () => client.embeddings.create({ model: env.EMBEDDING_MODEL, input: texts }));
  totals.embeddingCalls += 1;
  totals.embeddingTexts += texts.length;
  // Gemini reports no embedding usage: estimate tokens as characters / 4.
  const estimated = texts.reduce((n, t) => n + Math.ceil(t.length / 4), 0);
  await usageListener?.({ stage: "embed", label: "embed", provider: "main", model: env.EMBEDDING_MODEL, input: estimated, output: 0, thinking: 0, apiMs, mock: process.env.LLM_MOCK === "1" });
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
  provider?: Provider; // defaults to "main"
};

const FAILED_DIR = "logs/failed";

// Rough token estimate made before a call: prompt characters / 4, plus room for the reply.
const REPLY_ALLOWANCE = 300;
function estimateTokens(system: string, user: string): number {
  return Math.ceil((system.length + user.length) / 4) + REPLY_ALLOWANCE;
}

/** One LLM call that must return JSON matching `schema`. Throws if it doesn't. */
export async function callJson<T extends z.ZodTypeAny>({ label, system, user, schema, temperature, model, provider = "main" }: CallJsonArgs<T>): Promise<z.infer<T>> {
  const { client, env } = getClient(provider);
  const started = Date.now();
  const estimate = estimateTokens(system, user);

  const { result: res, apiMs } = await withRateLimit(label, provider, () =>
    client.chat.completions.create({
      model: model ?? env.LLM_MODEL,
      temperature,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }), estimate);

  logUsage(label, provider, res.usage, Date.now() - started, apiMs);
  await usageListener?.(record(label, provider, res.usage, model ?? env.LLM_MODEL, apiMs));
  // Groq's free limit is tokens per minute: the slot booked the estimate; charge what the call used beyond it.
  if (provider === "groq") {
    const extra = (res.usage?.total_tokens ?? 0) - estimate;
    if (extra > 0) await pacer.charge("groq", Math.ceil((extra / env.GROQ_TPM) * 60_000));
  }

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
  return structuredClone(totals);
}

function record(label: string, provider: Provider, usage: OpenAI.CompletionUsage | undefined, model: string, apiMs: number): CallRecord {
  const input = usage?.prompt_tokens ?? 0, output = usage?.completion_tokens ?? 0;
  const thinking = Math.max(0, (usage?.total_tokens ?? 0) - input - output);
  return { stage: stageOf(label), label, provider, model, input, output, thinking, apiMs, mock: process.env.LLM_MOCK === "1" };
}

function logUsage(label: string, provider: Provider, usage: OpenAI.CompletionUsage | undefined, ms: number, apiMs: number): void {
  const input = usage?.prompt_tokens ?? 0;
  const output = usage?.completion_tokens ?? 0;
  const thinking = Math.max(0, (usage?.total_tokens ?? 0) - input - output);

  totals.calls += 1;
  totals.inputTokens += input;
  totals.outputTokens += output;
  totals.thinkingTokens += thinking;
  const p = (totals.byProvider[provider] ??= { calls: 0, inputTokens: 0, outputTokens: 0 });
  p.calls += 1;
  p.inputTokens += input;
  p.outputTokens += output;

  totals.apiMsByStage[stageOf(label)] ??= [];
  totals.apiMsByStage[stageOf(label)]!.push(apiMs);
  if (process.env.LLM_QUIET !== "1") {
    console.log(`[llm${provider === "main" ? "" : ":" + provider}] ${label}: in=${input} out=${output} thinking=${thinking} (${ms} ms, api ${apiMs} ms)`);
  }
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
