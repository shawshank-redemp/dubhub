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
  // Optional: a different (e.g. cheaper) model for the correctness checker. Defaults to LLM_MODEL.
  LLM_CHECKER_MODEL: z.string().optional(),
  // Optional: model for the difficulty rating (low stakes, never rejects). Defaults to LLM_MODEL.
  LLM_DIFFICULTY_MODEL: z.string().optional(),
  EMBEDDING_MODEL: z.string().default("gemini-embedding-001"),
  // Minimum gap between chat calls. 4000 ms = 15/min, the Gemini free-tier limit.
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
