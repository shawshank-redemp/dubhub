// The private playtest page: GET /stats?key=<STATS_KEY>. Server-rendered HTML, no client code.
// "Does predicted difficulty match reality?" is measured per item, only on items with at least
// MIN_ANSWERS answers (one answer is a coin flip, not a rate):
//   observed difficulty = share of answers that were wrong (the same scale as the prediction)
//   band match          = predicted and observed fall in the same Easy / Medium / Hard band
//   mean abs. error     = average |predicted - observed|
//   Pearson r           = do harder-predicted items get more wrong answers? (needs 3+ items)

import { band } from "../difficultyBand.js";
import type { Group, ItemResult, PlaytestStats } from "../db.js";

export const MIN_ANSWERS = 3;

export type Agreement = { items: number; bandMatch: number | null; meanAbsError: number | null; pearson: number | null };

export function agreement(items: ItemResult[]): Agreement {
  const rated = items.filter((i) => i.answers >= MIN_ANSWERS).map((i) => ({ p: i.predicted, o: 1 - i.correct }));
  if (!rated.length) return { items: 0, bandMatch: null, meanAbsError: null, pearson: null };
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  return {
    items: rated.length,
    bandMatch: mean(rated.map((r) => (band(r.p) === band(r.o) ? 1 : 0))),
    meanAbsError: mean(rated.map((r) => Math.abs(r.p - r.o))),
    pearson: rated.length >= 3 ? pearson(rated.map((r) => r.p), rated.map((r) => r.o)) : null,
  };
}

function pearson(x: number[], y: number[]): number | null {
  const mx = x.reduce((a, b) => a + b, 0) / x.length, my = y.reduce((a, b) => a + b, 0) / y.length;
  let sxy = 0, sxx = 0, syy = 0;
  x.forEach((xi, i) => { sxy += (xi - mx) * (y[i]! - my); sxx += (xi - mx) ** 2; syy += (y[i]! - my) ** 2; });
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null; // undefined when every value is the same
}

const pct = (x: number | null) => (x === null ? "–" : `${Math.round(x * 100)}%`);
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const FORMAT: Record<string, string> = { mcq: "MCQ", pairit: "Pair It", lifeline: "Lifeline" };
const WATCHED: Record<string, string> = { yes: "Watched", highlights: "Highlights only", no: "Did not watch", "not asked": "Not asked (before the question)" };

function table(head: string[], rows: string[][], cls = ""): string {
  return `<table class="${cls}"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${
    rows.length ? rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("") : `<tr><td colspan="${head.length}" class="muted">No answers yet</td></tr>`
  }</tbody></table>`;
}

const groupRows = (gs: Group[], name: (g: string) => string) => gs.map((g) => [esc(name(g.group)), String(g.players), String(g.answers), pct(g.correct)]);

export function renderStats(s: PlaytestStats): string {
  const a = agreement(s.items);
  const bandRows = ["Easy", "Medium", "Hard", "unknown"].flatMap((b) => {
    const g = s.byBand.find((x) => x.group === b);
    return g ? [[b, String(g.answers), pct(g.correct), pct(g.predicted == null ? null : 1 - g.predicted)]] : [];
  });
  const itemRows = s.items.map((i) => {
    const counted = i.answers >= MIN_ANSWERS;
    const same = band(i.predicted) === band(1 - i.correct);
    return [
      `<small>${esc(FORMAT[i.itemType] ?? i.itemType)}</small><span class="q">${esc(i.text ?? i.itemId)}</span>`,
      `${i.predicted.toFixed(2)}<small>${band(i.predicted)}</small>`,
      `${(1 - i.correct).toFixed(2)}<small>${band(1 - i.correct)}</small>`,
      String(i.answers),
      counted ? (same ? `<span class="ok">✓</span>` : `<span class="no">✗</span>`) : `<span class="muted">n&lt;${MIN_ANSWERS}</span>`,
    ];
  });

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Playtest stats</title><style>
:root{color-scheme:dark;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
body{background:#0b0d12;color:#eceef4;margin:0;padding:16px;max-width:760px;margin:0 auto}
h1{font-size:20px;margin:4px 0 14px}h2{font-size:15px;margin:22px 0 8px;color:#b3a2ff}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px}
.kpi{background:#151922;border:1px solid #262c3a;border-radius:12px;padding:10px 12px}
.kpi b{display:block;font-size:22px;font-variant-numeric:tabular-nums}.kpi span{color:#8d94a8;font-size:12px}
.wrap{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #262c3a;vertical-align:top}th{color:#8d94a8;font-weight:600}
small,.muted{color:#8d94a8}.ok{color:#2bb673;font-weight:800}.no{color:#e5484d;font-weight:800}
td small{display:block;font-size:11px}.q{display:block}table.items td:nth-child(n+2){white-space:nowrap}p.note{color:#8d94a8;font-size:12px;line-height:1.5}
</style></head><body>
<h1>Playtest stats</h1>
<div class="kpis">
  <div class="kpi"><b>${s.playersAsked}</b><span>players (answered the first screen)</span></div>
  <div class="kpi"><b>${s.playersAnswering}</b><span>players who answered an item</span></div>
  <div class="kpi"><b>${s.answers}</b><span>answers</span></div>
  <div class="kpi"><b>${pct(s.correct)}</b><span>correct overall</span></div>
</div>

<h2>By watched group</h2>
<div class="wrap">${table(["Group", "Players", "Answers", "Correct"], groupRows(s.byWatched, (g) => WATCHED[g] ?? g))}</div>

<h2>By format</h2>
<div class="wrap">${table(["Format", "Players", "Answers", "Correct"], groupRows(s.byFormat, (g) => FORMAT[g] ?? g))}</div>

<h2>By difficulty label</h2>
<div class="wrap">${table(["Label", "Answers", "Correct (real)", "Correct (predicted)"], bandRows)}</div>

<h2>Predicted difficulty vs reality</h2>
<div class="kpis">
  <div class="kpi"><b>${pct(a.bandMatch)}</b><span>items in the same band (of ${a.items} with ${MIN_ANSWERS}+ answers)</span></div>
  <div class="kpi"><b>${a.meanAbsError === null ? "–" : a.meanAbsError.toFixed(2)}</b><span>mean |predicted − real| difficulty</span></div>
  <div class="kpi"><b>${a.pearson === null ? "–" : a.pearson.toFixed(2)}</b><span>Pearson r, predicted vs real (needs 3+ items)</span></div>
</div>
<p class="note">Difficulty = share of answers that were wrong. Real difficulty per item = 1 − its correct rate.
Bands: Easy &lt; 0.35 ≤ Medium &lt; 0.65 ≤ Hard. Only items with ${MIN_ANSWERS}+ answers count towards the three numbers above.
Format and predicted difficulty are stored with each answer, so later redeploys do not change these numbers.</p>
<div class="wrap">${table(["Item", "Predicted", "Real", "n", "Same band"], itemRows, "items")}</div>
</body></html>`;
}
