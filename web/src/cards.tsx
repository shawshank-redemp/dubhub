import { useMemo, useState } from "react";
import type { Choice, Graded, LifelineItem, McqItem, PairItItem } from "./api";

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

  return (
    <div className="body">
      <h1 className="question">{item.payload.title}</h1>
      <p className="hint">{result ? "Here is how they matched up." : "Tap a player, then the performance that is theirs."}</p>
      <div className="pairs">
        <div className="col">
          {players.map((p) => (
            <button
              key={p}
              className={`tile ${active === p ? "active" : ""} ${result ? (truth[p] === links[p] ? "right" : "wrong") : ""}`}
              style={links[p] ? { borderColor: colorOf[p] } : undefined}
              disabled={!!result}
              onClick={() => setActive(p)}
            >
              {p}
              {result && truth[p] !== links[p] && <small>{truth[p]}</small>}
            </button>
          ))}
        </div>
        <div className="col">
          {stats.map((s) => {
            const owner = statOwner(s);
            return (
              <button key={s} className="tile stat" style={owner ? { borderColor: colorOf[owner] } : undefined} disabled={!!result || !active} onClick={() => pickStat(s)}>
                {s}
              </button>
            );
          })}
        </div>
      </div>
      {!result && (
        <button className="primary wide" disabled={Object.keys(links).length !== 4} onClick={() => onAnswer({ pairs: players.map((p) => ({ player: p, stat: links[p]! })) })}>
          Check pairs
        </button>
      )}
    </div>
  );
}

export function Lifeline({ item, result, onAnswer }: Props<LifelineItem>) {
  // The feed has no answers, so the player commits first (self-reported), then the server reveals it.
  return (
    <div className="body">
      <p className="hint">Who is this {item.payload.answerKind}? Think of your answer, then reveal.</p>
      <h1 className="question clue">“{item.payload.clue}”</h1>
      {!result ? (
        <div className="self">
          <button className="ghost" onClick={() => onAnswer({ knew: false })}>
            No idea
          </button>
          <button className="primary" onClick={() => onAnswer({ knew: true })}>
            I've got it
          </button>
        </div>
      ) : (
        <div className="reveal">
          <div className="answer">{result.answer.answer}</div>
        </div>
      )}
    </div>
  );
}
