import dotenv from "dotenv";
import { z } from "zod";

dotenv.config({ quiet: true });

// Each part of the app asks only for the env vars it needs,
// so `npm run matches` works without an LLM key and vice versa.

const CricketEnv = z.object({
  CRICKETDATA_API_KEY: z.string().min(1, "CRICKETDATA_API_KEY is missing (see .env.example)"),
});

const LlmEnv = z.object({
  LLM_BASE_URL: z.string().url("LLM_BASE_URL must be a URL"),
  LLM_API_KEY: z.string().min(1, "LLM_API_KEY is missing (see .env.example)"),
  LLM_MODEL: z.string().min(1, "LLM_MODEL is missing (see .env.example)"),
  // Optional: a different model for the correctness checker. Defaults to LLM_MODEL on the main provider.
  LLM_CHECKER_MODEL: z.string().optional(),
  // Which provider the checker runs on: "main" (LLM_BASE_URL) or "groq". A different provider than the
  // writer keeps the two independent (different model family, different training data).
  LLM_CHECKER_PROVIDER: z.enum(["main", "groq"]).default("main"),
  // Groq (free tier): OpenAI-compatible. Only needed when a stage uses provider "groq".
  GROQ_API_KEY: z.string().optional(),
  GROQ_BASE_URL: z.string().url().default("https://api.groq.com/openai/v1"),
  // Groq free tier on gpt-oss-120b: 30 requests/min, 8,000 tokens/min, 100 requests/day.
  // Calls are spaced by tokens: after a call that used N tokens, wait N / GROQ_TPM minutes.
  GROQ_TPM: z.coerce.number().int().min(1).default(8000),
  GROQ_MIN_INTERVAL_MS: z.coerce.number().int().min(0).default(2000),
  // Optional: model for the difficulty rating (low stakes, never rejects). Defaults to LLM_MODEL.
  LLM_DIFFICULTY_MODEL: z.string().optional(),
  EMBEDDING_MODEL: z.string().default("gemini-embedding-001"),
  // Minimum gap between chat calls on the main provider. 4000 ms = 15/min, the Gemini free-tier limit.
  LLM_MIN_INTERVAL_MS: z.coerce.number().int().min(0).default(4000),
});

function load<T extends z.ZodTypeAny>(schema: T): z.infer<T> {
  const result = schema.safeParse(process.env);
  if (!result.success) {
    const messages = result.error.issues.map((i) => `  - ${i.message}`).join("\n");
    console.error(`Config error:\n${messages}`);
    process.exit(1);
  }
  return result.data;
}

export const cricketEnv = () => load(CricketEnv);
export const llmEnv = () => load(LlmEnv);
