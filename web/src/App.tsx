import { useCallback, useEffect, useRef, useState } from "react";
import { fetchFeed, postAnswer, type Choice, type Graded, type Item } from "./api";
import { Lifeline, Mcq, PairIt } from "./cards";

const LEVELS: { label: string; value: number | null }[] = [
  { label: "Mixed", value: null },
  { label: "Easy", value: 0.2 },
  { label: "Medium", value: 0.5 },
  { label: "Hard", value: 0.8 },
];

export function App() {
  const [level, setLevel] = useState<number | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [index, setIndex] = useState(0);
  const [results, setResults] = useState<Record<string, Graded>>({});
  const [error, setError] = useState<string | null>(null);
  const shownAt = useRef(Date.now());

  useEffect(() => {
    setItems([]);
    setIndex(0);
    setResults({});
    fetchFeed(level).then(setItems, (e) => setError(String(e)));
  }, [level]);

  useEffect(() => {
    shownAt.current = Date.now();
  }, [index, items]);

  const item = items[index];
  const answered = item ? results[item.id] : undefined;
  const done = items.length > 0 && index >= items.length;
  const score = Object.values(results).filter((r) => r.correct).length;

  const next = useCallback(() => setIndex((i) => Math.min(i + 1, items.length)), [items.length]);
  const submit = async (choice: Choice) => {
    if (!item || answered) return;
    try {
      const graded = await postAnswer(item.id, choice, Date.now() - shownAt.current);
      setResults((r) => ({ ...r, [item.id]: graded }));
    } catch (e) {
      setError(String(e));
    }
  };

  // Swipe left (or press the right arrow key) for the next card.
  const touchX = useRef<number | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "ArrowRight" && next();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [next]);

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          fresh<span>trivia</span>
        </div>
        <div className="levels" role="tablist" aria-label="Difficulty">
          {LEVELS.map((l) => (
            <button key={l.label} role="tab" aria-selected={level === l.value} className={level === l.value ? "chip on" : "chip"} onClick={() => setLevel(l.value)}>
              {l.label}
            </button>
          ))}
        </div>
      </header>

      <main
        className="stage"
        onTouchStart={(e) => (touchX.current = e.touches[0]!.clientX)}
        onTouchEnd={(e) => {
          if (touchX.current !== null && touchX.current - e.changedTouches[0]!.clientX > 60) next();
          touchX.current = null;
        }}
      >
        {error && <div className="card note">Something went wrong: {error}</div>}
        {!error && items.length === 0 && <div className="card note">Loading…</div>}
        {item && (
          <article className="card" key={item.id}>
            <div className="card-head">
              <span className={`format f-${item.type}`}>{item.type === "mcq" ? "Quiz" : item.type === "pairit" ? "Pair It" : "Lifeline"}</span>
              <span className="match">{item.matchName}</span>
              <DifficultyBadge item={item} />
            </div>
            {item.type === "mcq" && <Mcq item={item} result={answered} onAnswer={submit} />}
            {item.type === "pairit" && <PairIt item={item} result={answered} onAnswer={submit} />}
            {item.type === "lifeline" && <Lifeline item={item} result={answered} onAnswer={submit} />}
            {answered && item.type !== "pairit" && (
              <div className={answered.correct ? "verdict good" : "verdict bad"}>
                <strong>{item.type === "lifeline" ? (answered.correct ? "Nice one" : "Now you know") : answered.correct ? "Correct" : "Not quite"}</strong>
                <p>{answered.explanation}</p>
              </div>
            )}
          </article>
        )}
        {done && (
          <div className="card note">
            <h2>
              {score} / {Object.keys(results).length} correct
            </h2>
            <p>Every item was built from a real scorecard and checked automatically before it reached you.</p>
            <button className="primary" onClick={() => setLevel((l) => (l === null ? 0.5 : null))}>
              Play another set
            </button>
          </div>
        )}
      </main>

      {item && (
        <footer className="bottom">
          <span className="progress">
            {index + 1} / {items.length}
          </span>
          <button className={answered ? "primary" : "ghost"} onClick={next}>
            {answered ? "Next →" : "Skip →"}
          </button>
        </footer>
      )}
    </div>
  );
}

/** Easy / Medium / Hard for players; the number and its parts stay in the tooltip. Bands match the level tabs (0.2 / 0.5 / 0.8). */
function DifficultyBadge({ item }: { item: Item }) {
  const d = item.difficulty;
  const [tone, label] = d < 0.35 ? ["easy", "Easy"] : d < 0.65 ? ["mid", "Medium"] : ["hard", "Hard"];
  const p = item.difficultyParts;
  const title = `Predicted difficulty ${d.toFixed(2)}: player fame ${p.fame}/5, ${p.questionType.replace("_", " ")}, ${p.prominence.replace("_", " ")} match`;
  return (
    <span className={`badge ${tone}`} title={title} aria-label={`${label}. ${title}`}>
      {label}
    </span>
  );
}
