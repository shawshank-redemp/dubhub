import { useCallback, useEffect, useMemo, useState } from "react";
import { guessLetter, type Choice, type Graded, type LifelineItem, type McqItem, type PairItItem } from "./api";

type Props<T> = { item: T; result?: Graded; onAnswer: (c: Choice) => void };

export function Mcq({ item, result, onAnswer }: Props<McqItem>) {
  const [picked, setPicked] = useState<number | null>(null);
  const correctIndex = result?.answer?.answerIndex as number | undefined;
  return (
    <div className="body">
      <h1 className="question">{item.payload.question}</h1>
      <div className="options">
        {item.payload.options.map((o, i) => {
          const state = result ? (i === correctIndex ? "right" : i === picked ? "wrong" : "dim") : picked === i ? "picked" : "";
          return (
            <button
              key={o}
              className={`option ${state}`}
              disabled={!!result}
              onClick={() => {
                setPicked(i);
                onAnswer({ answerIndex: i });
              }}
            >
              <span className="key">{String.fromCharCode(65 + i)}</span>
              {o}
            </button>
          );
        })}
      </div>
    </div>
  );
}

const PAIR_COLORS = ["#7c5cff", "#16b8a6", "#f5a524", "#ef5da8"];

export function PairIt({ item, result, onAnswer }: Props<PairItItem>) {
  const { players, stats } = item.payload;
  const [links, setLinks] = useState<Record<string, string>>({}); // player -> stat
  const [active, setActive] = useState<string | null>(null);
  const colorOf = useMemo(() => {
    const m: Record<string, string> = {};
    Object.keys(links).forEach((p, i) => (m[p] = PAIR_COLORS[i % 4]!));
    return m;
  }, [links]);
  const statOwner = (s: string) => Object.keys(links).find((p) => links[p] === s);
  const truth: Record<string, string> = result ? Object.fromEntries(result.answer.pairs.map((p: any) => [p.player, p.stat])) : {};

  const pickStat = (s: string) => {
    if (result || !active) return;
    setLinks((l) => {
      const next = { ...l };
      for (const p of Object.keys(next)) if (next[p] === s) delete next[p]; // a stat belongs to one player
      next[active] = s;
      return next;
    });
    setActive(null);
  };

  // After "Check pairs": each pair stays where it is, green or red, with the right stat under a wrong one.
  if (result) {
    return (
      <div className="body">
        <h1 className="question">{item.payload.title}</h1>
        <div className="pair-rows">
          {players.map((p, i) => {
            const ok = result.perPair ? result.perPair[i] : truth[p] === links[p];
            return (
              <div key={p} className={`pair-row ${ok ? "right" : "wrong"}`}>
                <span className="mark" aria-label={ok ? "correct" : "wrong"}>{ok ? "✓" : "✗"}</span>
                <span className="who">{p}</span>
                <span className="what">
                  <span className={ok ? "" : "struck"}>{links[p]}</span>
                  {!ok && <small>{truth[p]}</small>}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="body">
      <h1 className="question">{item.payload.title}</h1>
      <p className="hint">Tap a player, then the performance that is theirs.</p>
      <div className="pairs">
        <div className="col">
          {players.map((p) => (
            <button key={p} className={`tile ${active === p ? "active" : ""}`} style={links[p] ? { borderColor: colorOf[p] } : undefined} onClick={() => setActive(p)}>
              {p}
            </button>
          ))}
        </div>
        <div className="col">
          {stats.map((s) => {
            const owner = statOwner(s);
            return (
              <button key={s} className="tile stat" style={owner ? { borderColor: colorOf[owner] } : undefined} disabled={!active} onClick={() => pickStat(s)}>
                {s}
              </button>
            );
          })}
        </div>
      </div>
      <button className="primary wide" disabled={Object.keys(links).length !== 4} onClick={() => onAnswer({ pairs: players.map((p) => ({ player: p, stat: links[p]! })) })}>
        Check pairs
      </button>
    </div>
  );
}

const KEY_ROWS = ["QWERTYUIOP", "ASDFGHJKL", "ZXCVBNM"];

export function Lifeline({ item, result, onAnswer }: Props<LifelineItem>) {
  // Guess the hidden name letter by letter. The page never has the name: the server says where each
  // guessed letter appears, and grades the whole guess sequence at the end.
  const { pattern, lives, clue } = item.payload;
  const chars = [...pattern];
  const [found, setFound] = useState<Record<number, string>>({}); // tile index -> letter shown
  const [guessed, setGuessed] = useState<string[]>([]);
  const [wrong, setWrong] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const livesLeft = lives - wrong.length;
  const toFind = chars.filter((c) => c === "_").length;
  const over = !!result || livesLeft <= 0 || Object.keys(found).length === toFind;

  const guess = useCallback(
    async (letter: string) => {
      if (over || busy || guessed.includes(letter)) return;
      setBusy(true);
      try {
        const at = await guessLetter(item.id, letter);
        const letters = [...guessed, letter];
        setGuessed(letters);
        const nextFound = { ...found, ...Object.fromEntries(at.map((i) => [i, letter])) };
        const nextWrong = at.length ? wrong : [...wrong, letter];
        setFound(nextFound);
        setWrong(nextWrong);
        // Game over (solved or no lives left): the server replays the guesses and reveals the name.
        if (Object.keys(nextFound).length === toFind || nextWrong.length >= lives) onAnswer({ letters });
      } finally {
        setBusy(false);
      }
    },
    [over, busy, guessed, found, wrong, item.id, toFind, lives, onAnswer],
  );

  // A physical keyboard works too (desktop).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || !/^[a-z]$/i.test(e.key)) return;
      guess(e.key.toUpperCase());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [guess]);

  const answer = result ? [...String(result.answer.answer)] : null;
  // Split into words for wrapping, keeping each tile's index in the full name.
  const words: { ch: string; i: number }[][] = [[]];
  chars.forEach((ch, i) => (ch === " " ? words.push([]) : words[words.length - 1]!.push({ ch, i })));

  return (
    <div className="body">
      <p className="hint">Who is this player?</p>
      <h1 className="question clue">“{clue}”</h1>
      <div className="hearts" aria-label={`${livesLeft} of ${lives} lives left`}>
        {Array.from({ length: lives }, (_, k) => (
          <span key={k} className={k < livesLeft ? "heart" : "heart lost"}>{k < livesLeft ? "♥" : "♡"}</span>
        ))}
      </div>
      <div className="name" aria-label="hidden name">
        {words.map((w, k) => (
          <span key={k} className="word">
            {w.map(({ ch, i }) =>
              ch !== "_" ? (
                <span key={i} className="glyph">{ch}</span>
              ) : (
                <span key={i} className={`ltile ${found[i] ? "hit" : answer ? "missed" : ""}`}>
                  {found[i] ? (answer ? answer[i]!.toUpperCase() : found[i]) : answer ? answer[i]!.toUpperCase() : ""}
                </span>
              ),
            )}
          </span>
        ))}
      </div>
      {!result && (
        <>
          <div className="keyboard">
            {KEY_ROWS.map((row) => (
              <div key={row} className="krow">
                {[...row].map((l) => (
                  <button
                    key={l}
                    className={`key ${wrong.includes(l) ? "no" : guessed.includes(l) ? "yes" : ""}`}
                    disabled={over || busy || guessed.includes(l)}
                    onClick={() => guess(l)}
                  >
                    {l}
                  </button>
                ))}
              </div>
            ))}
          </div>
          <button className="ghost wide giveup" disabled={over || busy} onClick={() => onAnswer({ letters: guessed })}>
            Give up
          </button>
        </>
      )}
    </div>
  );
}
