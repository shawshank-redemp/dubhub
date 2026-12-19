import type { CheckResult } from "./types.js";

// Check 1, format: code only, free, so it runs first.
// Takes `unknown` fields on purpose: the eval feeds it hand-made broken questions
// that would never get past the Question schema.

export type FormatInput = { options: unknown; answerIndex: unknown };

export function checkFormat(q: FormatInput): CheckResult {
  if (!Array.isArray(q.options) || q.options.length !== 4) {
    return fail(`expected exactly 4 options, got ${Array.isArray(q.options) ? q.options.length : typeof q.options}`);
  }
  if (q.options.some((o) => typeof o !== "string" || o.trim() === "")) {
    return fail("every option must be a non-empty string");
  }
  // "Mumbai", "mumbai " and "MUMBAI" count as the same option.
  const normalised = (q.options as string[]).map((o) => o.trim().toLowerCase().replace(/\s+/g, " "));
  const dupes = normalised.filter((o, i) => normalised.indexOf(o) !== i);
  if (dupes.length > 0) return fail(`options are not all different: "${dupes[0]}" appears more than once`);
  if (!Number.isInteger(q.answerIndex) || (q.answerIndex as number) < 0 || (q.answerIndex as number) > 3) {
    return fail(`answerIndex must be an integer 0-3, got ${String(q.answerIndex)}`);
  }
  return { ok: true };
}

function fail(explanation: string): CheckResult {
  return { ok: false, reason: "bad_format", explanation };
}
