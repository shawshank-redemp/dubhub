// Lifeline as a letter game: the player's name is hidden as tiles, the user guesses letters,
// and every wrong letter costs a life. The name never leaves the server until the game is over:
//   - the feed gets only the pattern ("_____ ______"), so the page knows the tile layout;
//   - POST /lifeline/letter returns where one guessed letter appears (no name);
//   - POST /answers sends the whole guess sequence, and the server replays it to grade.

export const LIVES = 5;

/** Comparable form of one character: accents removed, upper case ("é" -> "E"). */
function norm(ch: string): string {
  return ch.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase();
}

const isLetter = (ch: string) => /^[A-Z]$/.test(norm(ch));

/** "Rohit Sharma" -> "_____ ______". Spaces, hyphens, apostrophes and dots stay visible. */
export function pattern(answer: string): string {
  return [...answer].map((ch) => (isLetter(ch) ? "_" : ch)).join("");
}

/** Indexes in the name where this letter appears (empty = a wrong guess). */
export function positions(answer: string, letter: string): number[] {
  const l = norm(letter);
  return [...answer].flatMap((ch, i) => (isLetter(ch) && norm(ch) === l ? [i] : []));
}

/** Replay a guess sequence: solved if every letter is found before the lives run out. */
export function gradeLetters(answer: string, letters: string[]): { correct: boolean; wrong: number } {
  const needed = new Set([...answer].filter(isLetter).map(norm));
  const tried = new Set<string>();
  let wrong = 0;
  for (const raw of letters) {
    const l = norm(raw);
    if (tried.has(l)) continue; // a repeated letter costs nothing
    tried.add(l);
    if (needed.has(l)) needed.delete(l);
    else wrong++;
    if (needed.size === 0) return { correct: true, wrong };
    if (wrong >= LIVES) return { correct: false, wrong };
  }
  return { correct: false, wrong }; // gave up or ran out of lives
}
