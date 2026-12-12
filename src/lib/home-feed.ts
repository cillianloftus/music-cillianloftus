/**
 * The front page's endless feed: after the fixed sections, one page after
 * another of things from the library, mixed: an album off the shelves, a
 * song rated highly, a closer look at an artist or genre, something the
 * ratings show. All of it from the rated songs' facts (kept, discover.ts),
 * so a page costs one small lookup for covers. Each visit brings its own
 * seed, so the order is new every time, and a page is the same for a seed,
 * so asking twice never repeats or skips. Past the end of a pool it goes
 * round again.
 */

import { discover, mean, type Finding, type TrackFact } from './discover';
import { spotlights, type Spotlight } from './spotlight';

export interface FeedAlbum {
  kind: 'album';
  albumId: string;
  /** Why it is here, in a few words. */
  why: string;
  rated: number;
  average: number;
  best: { id: string; title: string; score: number };
}

export interface FeedSong {
  kind: 'song';
  why: string;
  fact: TrackFact;
}

export type FeedItem = FeedAlbum | FeedSong | { kind: 'spotlight'; spotlight: Spotlight } | { kind: 'finding'; finding: Finding };

/** Each page, in this order: ten things, no two of a kind together. */
const SHAPE = ['album', 'finding', 'song', 'spotlight', 'album', 'song', 'finding', 'album', 'song', 'finding'] as const;
const per = (kind: (typeof SHAPE)[number]) => SHAPE.filter((k) => k === kind).length;

/** A small seeded generator, so a seed always deals the same order. */
export function seeded(seed: string): () => number {
  let h = 2166136261;
  for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

export function shuffled<T>(items: T[], seed: string): T[] {
  const out = [...items];
  const random = seeded(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** The n items of a pool for a page, going round once the pool runs out. */
function take<T>(pool: T[], page: number, n: number): T[] {
  if (pool.length === 0) return [];
  return Array.from({ length: Math.min(n, pool.length) }, (_, i) => pool[(page * n + i) % pool.length]!);
}

const year = (date: string | null) => (date ? date.slice(0, 4) : null);

function albumWhy(average: number, released: string | null, rated: number, random: () => number): string {
  const options = [`${rated} songs rated, averaging ${Math.round(average)}`];
  if (average >= 88) options.push('One of your favourites');
  if (average < 72) options.push('Worth another listen?');
  if (year(released)) options.push(`Back to ${year(released)}`);
  options.push('From your shelves');
  return options[Math.floor(random() * options.length)]!;
}

function songWhy(f: TrackFact): string {
  if (f.score >= 97) return 'One of your very best';
  if (f.plays >= 25) return `Played ${f.plays} times`;
  if (f.gut !== null && Math.abs(f.gut - f.score) >= 10) return `Your gut said ${Math.round(f.gut)}`;
  return `You rated it ${Math.round(f.score)}`;
}

export function feedPage(facts: TrackFact[], seed: string, page: number): FeedItem[] {
  // Albums with three or more songs rated, from the songs' facts.
  const albums = new Map<string, TrackFact[]>();
  for (const f of facts) {
    if (!f.albumId || f.extra) continue;
    const list = albums.get(f.albumId) ?? [];
    list.push(f);
    albums.set(f.albumId, list);
  }
  const albumPool = shuffled(
    [...albums.entries()].filter(([, songs]) => songs.length >= 3),
    `${seed}:albums`,
  );
  // Songs rated well: the ones worth a second look.
  const songPool = shuffled(
    facts.filter((f) => f.score >= 80),
    `${seed}:songs`,
  );
  const findingPool = shuffled(discover(facts, { limit: 80 }), `${seed}:findings`);
  const spots = spotlights(facts, { seed: `${seed}:spots`, count: per('spotlight'), skip: page * per('spotlight') });

  const random = seeded(`${seed}:${page}`);
  const queues = {
    album: take(albumPool, page, per('album')).map(([albumId, songs]): FeedItem => {
      const best = [...songs].sort((a, b) => b.score - a.score)[0]!;
      const average = mean(songs.map((s) => s.score));
      return {
        kind: 'album',
        albumId,
        why: albumWhy(average, best.released, songs.length, random),
        rated: songs.length,
        average,
        best: { id: best.id, title: best.title, score: Math.round(best.score) },
      };
    }),
    song: take(songPool, page, per('song')).map((fact): FeedItem => ({ kind: 'song', why: songWhy(fact), fact })),
    finding: take(findingPool, page, per('finding')).map((finding): FeedItem => ({ kind: 'finding', finding })),
    spotlight: spots.map((spotlight): FeedItem => ({ kind: 'spotlight', spotlight })),
  };
  const out: FeedItem[] = [];
  for (const kind of SHAPE) {
    const next = queues[kind].shift();
    if (next) out.push(next);
  }
  return out;
}
