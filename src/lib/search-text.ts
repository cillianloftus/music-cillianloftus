/**
 * The words of a search: how typed text and names are read, how well one
 * answers the other, and what a mistyped word was probably meant to be.
 * Pure; src/lib/search.ts does the reading.
 */

/** Letters no accent-stripping reaches (they are letters of their own), as people type them. */
const LETTERS: Record<string, string> = { ø: 'o', æ: 'ae', œ: 'oe', ß: 'ss', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ı: 'i' };

/** Lower case, accents off, apostrophes gone: "Didn’t" and "didnt" read alike. */
export function fold(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’‘ʼ]/g, '')
    .replace(/[øæœßłđðþı]/g, (c) => LETTERS[c]!);
}

const split = (text: string) => text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** A name with punctuation and spaces taken out and $ read as s, as indexed (0044). */
export function squash(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/\$/g, 's')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

const squashed = (text: string) => squash(fold(text));

/** Words that need not be there: "simon and garfunkel" is Simon & Garfunkel, "nasty by logic" Logic's Nasty. */
const OPTIONAL = new Set(['the', 'and', 'by', 'feat', 'ft', 'featuring']);

/** Other ways a word is written, each finding the rest: "part 2", "Pt. II". */
const SAME: string[][] = [
  ['part', 'pt'],
  ['volume', 'vol'],
  ['one', '1'],
  ['two', '2', 'ii'],
  ['three', '3', 'iii'],
  ['four', '4', 'iv'],
  ['five', '5', 'v'],
  ['six', '6', 'vi'],
  ['seven', '7', 'vii'],
  ['eight', '8', 'viii'],
  ['nine', '9', 'ix'],
  ['ten', '10', 'x'],
];
// A lone "v" or "x" typed is a letter (a title, or one being started), not a number.
const SAME_AS = new Map(SAME.flatMap((ways) => ways.filter((w) => w !== 'v' && w !== 'x').map((w) => [w, ways] as const)));

export interface Typed {
  text: string;
  /** Every word that must be found, each with its other spellings, the typed one first. */
  words: string[][];
  squash: string;
  /** For words put right (likely): how far each spelling is from what was typed. */
  slips?: Map<string, number>;
}

/** Typed text as words to look for. `words` is empty when there is nothing to match by (only symbols). */
export function read(text: string): Typed {
  const all = split(text.normalize('NFKC').replace(/['’‘ʼ]/g, '')).slice(0, 8);
  const needed = all.filter((w) => !OPTIONAL.has(w.toLowerCase()));
  const words = (needed.length ? needed : all).map((w) => [w, ...(SAME_AS.get(w.toLowerCase()) ?? []).filter((s) => s !== w.toLowerCase())]);
  return { text, words, squash: squash(text) };
}

/** Whether a word may be the start of a longer one. "4" is a number, not the start of 44. */
const mayGoOn = (word: string) => !/^\d$/.test(word);

/** One word as FTS5: a prefix, quoted, so nothing typed is read as syntax. Other spellings match whole. */
const term = (ways: string[]) => {
  const each = ways.map((w, i) => `"${w.replace(/"/g, '""')}"${i === 0 && mayGoOn(w) ? '*' : ''}`);
  return each.length > 1 ? `(${each.join(' OR ')})` : each[0]!;
};

/** Every one of these words. */
export const matchAll = (words: string[][]) => words.map(term).join(' AND ');

/** All of these words but any one. */
export const matchMost = (words: string[][]) => words.map((_, out) => `(${matchAll(words.filter((_, i) => i !== out))})`).join(' OR ');

/** Words in too many names to look anyone up by. */
const COMMON = new Set(['a', 'i', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'to', 'you', 'your', 'for', 'with', 'remix', 'live']);

/** Any of these words: whole, unless long enough to be the start of only a few names; the commonest left out. */
export function matchAny(words: string[][]): string {
  const telling = words.filter((ways) => !COMMON.has(ways[0]!.toLowerCase()));
  return (telling.length ? telling : words)
    .flatMap((ways) => ways.map((w, i) => `"${w.replace(/"/g, '""')}"${i === 0 && w.length > 2 ? '*' : ''}`))
    .join(' OR ');
}

export const MIN_QUERY_LENGTH = 2;

/**
 * Whether there is enough to search by: two characters, or one that is a
 * name in itself (Ed Sheeran's "÷", a single kanji), where one letter or
 * digit is only a word being started.
 */
export const searchable = (text: string) => {
  const t = text.trim();
  return t.length >= MIN_QUERY_LENGTH || /[^\p{Script=Latin}\p{N}\s]/u.test(t);
};

/**
 * Typed text as an FTS5 query: every word as a prefix, or the whole thing
 * squashed, against the squashed names (0044): "kaan" finds K.A.A.N.,
 * "acdc" AC/DC, "asap rocky" A$AP Rocky. Null when it has too few letters.
 */
export function toMatchQuery(input: string | Typed): string | null {
  const { words, squash: whole, slips } = typeof input === 'string' ? read(input) : input;
  if (words.map((w) => w[0]).join('').length < MIN_QUERY_LENGTH) return null;
  const each = matchAll(words);
  if (slips) return each;
  return whole.length >= MIN_QUERY_LENGTH && (words.length > 1 || whole !== words[0]![0]) ? `(${each}) OR "${whole}"*` : each;
}

/** The title without what editions and guests add: "Nasty (Remix) [feat. X]" is "Nasty". */
const bare = (name: string) =>
  name
    .replace(/\s*[([].*$/u, '')
    .replace(/\s+(?:-|–|—)\s+.*$/u, '')
    .replace(/\s+(?:feat|ft)\.?\s.*$/iu, '');

/** How well a name answers what was typed. */
export const FIT = { exact: 100, bare: 93, reordered: 88, starts: 80, startsInside: 74, whole: 64, prefix: 56, loose: 45 } as const;

/** From FIT.exact down to FIT.loose; each word the name has beyond those typed takes a little off, and each slip more. */
export function fit(name: string, typed: Typed): number {
  const words = typed.slips ? split(fold(name)) : [];
  const slip = typed.slips ? typed.words.reduce((sum, ways) => sum + slipOf(ways, words, typed.slips!), 0) : 0;
  return fitOf(name, typed) - 5 * slip;
}

/** How far the nearest of a word's spellings among these words is from what was typed. */
const slipOf = (ways: string[], words: string[], slips: Map<string, number>) => {
  const there = ways.filter((w) => words.includes(squashed(w)) || words.includes(fold(w))).map((w) => slips.get(w) ?? 0);
  return there.length ? Math.min(...there) : 0;
};

function fitOf(name: string, typed: Typed): number {
  const words = split(fold(name));
  const wanted = typed.words.map((ways) => ways.map(fold));
  const own = words.filter((w) => !OPTIONAL.has(w));
  const theirs = own.length ? own : words;
  const all = squashed(name);
  const q = squashed(typed.text);
  const said = (word: string, ways: string[]) => ways.includes(word);
  if (all === q && q !== '') return FIT.exact;
  if (q === '') return fold(name).trim() === fold(typed.text).trim() ? FIT.exact : FIT.loose;
  if (theirs.length === wanted.length && theirs.every((w, i) => said(w, wanted[i]!))) return FIT.exact - 1;
  const extra = Math.min(8, Math.max(0, theirs.length - wanted.length)) * 0.8;
  const core = bare(name);
  if (core && core !== name) {
    const coreWords = split(fold(core)).filter((w) => !OPTIONAL.has(w));
    if (squashed(core) === q || (coreWords.length > 0 && coreWords.length === wanted.length && coreWords.every((w, i) => said(w, wanted[i]!)))) return FIT.bare - extra;
  }
  if (theirs.length === wanted.length && wanted.every((ways) => theirs.some((w) => said(w, ways)))) return FIT.reordered;
  if (all.startsWith(q) || theirs.join('').startsWith(q)) {
    // At the end of a word, or in the middle of one still being typed.
    let run = '';
    const ends = [words, theirs].some((list) => ((run = ''), list.some((w) => (run += w) === q)));
    // In the middle of a later word is mostly chance: "bada" is not "Bad As We…".
    const inside = theirs[0]?.startsWith(q) || typed.words.length > 1;
    return (ends ? FIT.starts : inside ? FIT.startsInside : FIT.loose) - extra;
  }
  if (wanted.every((ways) => theirs.some((w) => said(w, ways)))) return FIT.whole - extra;
  if (wanted.every((ways) => theirs.some((w) => said(w, ways) || (mayGoOn(ways[0]!) && w.startsWith(ways[0]!))))) return FIT.prefix - extra;
  return FIT.loose - extra;
}

/** Which typed words a name has (a bit each), and how many of them whole. */
export function covers(name: string, typed: Typed): { mask: number; whole: number; complete: boolean } {
  const words = split(fold(name));
  let mask = 0;
  let whole = 0;
  const used = new Set<string>();
  typed.words.forEach((ways, i) => {
    const wanted = ways.map(fold);
    const exact = words.find((w) => wanted.includes(w));
    const found = exact ?? (wanted[0]!.length > 2 ? words.find((w) => w.startsWith(wanted[0]!)) : undefined);
    if (found === undefined) return;
    mask |= 1 << i;
    used.add(found);
    if (exact !== undefined) whole += 1;
  });
  const own = words.filter((w) => !OPTIONAL.has(w));
  return { mask, whole, complete: own.length > 0 && own.every((w) => used.has(w)) };
}

/** Edits (insert, delete, change, swap two) to turn a into b, giving up past max. */
export function editDistance(a: string, b: string, max = 3): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before: number[] = [];
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, before[j - 2]! + 1);
      current[j] = d;
      best = Math.min(best, d);
    }
    if (best > max) return max + 1;
    before = previous;
    previous = current;
  }
  return previous[b.length]!;
}

/**
 * Every word in the library's names, sorted: as it is typed ("badass"),
 * how many names have it, and as it is written where the index needs that
 * ("Bada$$", "MØ").
 */
export type Vocabulary = [word: string, names: number, written?: string][];

export function vocabulary(names: Iterable<string>): Vocabulary {
  const found = new Map<string, [number, string]>();
  for (const name of names) {
    for (const part of name.replace(/['’‘ʼ]/g, '').split(/[\s/\-–—,()[\]"“”:;]+/u)) {
      const word = squashed(part);
      if (!word || word.length > 24) continue;
      const known = found.get(word);
      if (known) known[0] += 1;
      else found.set(word, [1, part]);
    }
  }
  return [...found]
    .map(([word, [names, written]]): Vocabulary[number] => {
      // As the index folds it (accents only): written out only where typing the word would miss it.
      const indexed = written.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
      return split(indexed)[0] === word ? [word, names] : [word, names, written];
    })
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** Whether any word starts with this one. */
function isKnown(word: string, words: Vocabulary): boolean {
  let low = 0;
  let high = words.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (words[mid]![0] < word) low = mid + 1;
    else high = mid;
  }
  return words[low]?.[0].startsWith(word) ?? false;
}

/** Typos allowed in a word: one in a short word, two from five letters. */
const allowed = (word: string) => (word.length < 3 ? 0 : word.length < 5 ? 1 : 2);

/** The library's words nearest to one, nearest first, then those in the most names. */
function spellingsOf(word: string, words: Vocabulary): { text: string; slip: number }[] {
  const max = /^\d+$/.test(word) ? 0 : allowed(word);
  const near: { text: string; slip: number; names: number }[] = [];
  for (const [candidate, names, written] of max > 0 ? words : []) {
    if (candidate === word) {
      // Written so that the index misses it as typed ("badass", Bada$$).
      if (written) near.push({ text: written, slip: 0, names });
      continue;
    }
    if (candidate.length < word.length - max) continue;
    const whole = editDistance(word, candidate, max);
    // Or the start of a longer word, still being typed.
    const start = candidate.length > word.length ? editDistance(word, candidate.slice(0, word.length), max) + 0.6 : max + 1;
    const distance = Math.min(whole, start);
    // Few people get the first letter wrong.
    if (distance > 0 && distance <= max) near.push({ text: written ?? candidate, slip: distance + (candidate[0] === word[0] ? 0 : 0.7), names });
  }
  return near.sort((a, b) => a.slip - b.slip || b.names - a.names).slice(0, 12);
}

/**
 * The typed words with what each was probably meant to be: a word no name
 * has gives way to the nearest ones that names do have ("quadecca hant
 * you": Quadeca, haunt), and one that names have, but not together with
 * the others, may be a slip for another. A word nothing is near is left
 * out, so the rest can still be found (`dropped`). Null when that leaves
 * nothing to look for.
 */
export function likely(typed: Typed, words: Vocabulary): { typed: Typed; dropped: boolean } | null {
  const slips = new Map<string, number>();
  const findable = (word: string) => /^\d+$/.test(word) || isKnown(word, words) || spellingsOf(word, words).length > 0;
  // With a word given up on, the others are taken as typed: one guess at a time.
  const dropped = typed.words.some((ways) => !findable(squashed(ways[0]!)));
  const meant = typed.words.flatMap((ways): string[][] => {
    const word = squashed(ways[0]!);
    const known = isKnown(word, words);
    if (/^\d+$/.test(word) || (dropped && known)) return [ways];
    const spellings = spellingsOf(word, words);
    for (const s of spellings) slips.set(s.text, s.slip + (known ? 1 : 0));
    if (known) return [[...ways, ...spellings.map((s) => s.text)]];
    return spellings.length ? [spellings.map((s) => s.text)] : [];
  });
  if (meant.length === 0 || (slips.size === 0 && !dropped)) return null;
  const text = meant.map((w) => w[0]).join(' ');
  return { typed: { text, words: meant, squash: squash(text), slips }, dropped };
}

/** The words as found: each typed word in the spelling this answer (its name, and whose it is) has. */
export function asFound(typed: Typed, answer: string): string {
  const words = split(fold(answer));
  return typed.words
    .map((ways) => {
      const there = ways.filter((w) => words.includes(squashed(w)) || words.includes(fold(w)));
      const best = there.sort((a, b) => (typed.slips?.get(a) ?? 0) - (typed.slips?.get(b) ?? 0))[0];
      return best ?? ways[0]!;
    })
    .join(' ');
}
