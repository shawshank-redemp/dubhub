// Paid list prices (USD per 1M tokens) used for the cost report, with where each figure came from.
// Checked 2026-12-19. Token counts in this project are measured; rupees are derived from these prices.
//   - Gemini: the Gemini API pricing page (aistudio.google.com/docs/pricing, redirected from
//     ai.google.dev) no longer lists a Standard paid row for gemini-2.5-flash; $0.30 / $2.50 is Google's
//     Vertex AI listing for Gemini 2.5 Flash (thinking tokens are billed as output).
//   - gemini-embedding-001: $0.15 / 1M input tokens (Gemini API pricing page).
//   - Groq: groq.com/pricing shows no model table; $0.15 / $0.60 (120b) and $0.075 / $0.30 (20b) are the
//     figures third-party trackers attribute to Groq's model docs (Oct 2026). One tracker reports a Dec 2026
//     rise for 120b to $0.33 / $0.71: unverified, shown as a sensitivity line in the report.
//   - USD -> INR: 96.47 (latest dated rate found, Policybazaar, 20 Jul 2026).

export type Price = { input: number; output: number };

export const PRICES: Record<string, Price> = {
  "gemini-2.5-flash": { input: 0.30, output: 2.50 },
  "gemini-embedding-001": { input: 0.15, output: 0 },
  "gemini-3.1-flash-lite": { input: 0.25, output: 1.50 },
  "openai/gpt-oss-120b": { input: 0.15, output: 0.60 },
  "openai/gpt-oss-20b": { input: 0.075, output: 0.30 },
};

export const GROQ_120B_HIGH: Price = { input: 0.33, output: 0.71 }; // unverified Dec 2026 report
export const USD_INR = 96.47;

/** USD for one call: thinking tokens are billed at the output rate. */
export function usd(model: string, input: number, output: number, thinking: number, price = PRICES[model]): number {
  if (!price) throw new Error(`no price for model ${model}: add it to src/cost/prices.ts`);
  return (input * price.input + (output + thinking) * price.output) / 1e6;
}
