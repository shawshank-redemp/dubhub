import { z } from "zod";
import { callJson, getUsage } from "../llm/client.js";

// One tiny call to prove the LLM env vars, JSON mode, Zod validation and token logging all work.
const Reply = z.object({ answer: z.number(), word: z.string() });

const reply = await callJson({
  label: "llm:check",
  system: "You reply only with a JSON object.",
  user: 'What is 17 + 25? Reply as {"answer": <number>, "word": "<the number in English words>"}.',
  schema: Reply,
  temperature: 0,
});
console.log("reply:", reply);
console.log("usage:", getUsage());
