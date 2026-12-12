/**
 * A closer look at one artist or genre, for Insights: a different one each
 * visit. A handful of subjects are worked out (a sample the day picks, so
 * the handful changes too), and the browser shows the one seen longest ago
 * (src/lib/client/rotate.ts). Each has its numbers against the rest of the
 * library, its best and weakest songs, and what discover() finds in its
 * tracks alone.
 */

import { discover, mean, type Finding, type TrackFact } from './discover';

export interface Spotlight {
  key: string;
  kind: 'artist' | 'genre';
  name: string;
  href: string;
  rated: number;
  average: number;
  /** Where the average stands among subjects of the same kind with enough songs: 1 is the best. */
  rank: number;
  of: number;
  best: { id: string; title: string; score: number };
  weakest: { id: string; title: string; score: number };
  findings: Finding[];
  /** One more line: a genre's main artists, or an artist's best album. */
  also: { label: string; items: { name: string; href: string; note: string }[] } | null;
}

/** A genre's artists with the most songs in it, or an artist's best album with three or more rated. */
function alsoOf(kind: 'artist' | 'genre', tracks: TrackFact[]): Spotlight['also'] {
  const groups = new Map<string, { name: string; href: string; scores: number[] }>();
  for (const t of tracks) {
    const keys =
      kind === 'genre'
        ? t.credits.filter((c) => c.role === 'primary').map((c) => ({ id: c.id, name: c.name, href: `/artist/${c.id}` }))
        : t.albumId && t.albumTitle
          ? [{ id: t.albumId, name: t.albumTitle, href: `/album/${t.albumId}` }]
          : [];
    for (const k of keys) {
      const g = groups.get(k.id) ?? { name: k.name, href: k.href, scores: [] };
      g.scores.push(t.score);
      groups.set(k.id, g);
    }
  }
  const list = [...groups.values()];
  if (kind === 'genre') {
    const top = list.filter((g) => g.scores.length >= 2).sort((a, b) => b.scores.length - a.scores.length).slice(0, 3);
    return top.length ? { label: 'Mostly', items: top.map((g) => ({ name: g.name, href: g.href, note: `${g.scores.length}` })) } : null;
  }
  const albums = list.filter((g) => g.scores.length >= 3).sort((a, b) => mean(b.scores) - mean(a.scores));
  return albums.length >= 2 ? { label: 'Best album', items: [{ name: albums[0]!.name, href: albums[0]!.href, note: `${Math.round(mean(albums[0]!.scores))}` }] } : null;
}

const MIN_ARTIST = 8;
const MIN_GENRE = 12;

/** A small, seeded generator: the same day draws the same sample. */
function seeded(seed: string) {
  let h = 2166136261;
  for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

export function spotlights(facts: TrackFact[], { seed, count = 10, skip = 0 }: { seed: string; count?: number; skip?: number }): Spotlight[] {
  const artists = new Map<string, { name: string; tracks: TrackFact[] }>();
  const genres = new Map<string, { name: string; tracks: TrackFact[] }>();
  for (const f of facts) {
    for (const c of f.credits) {
      if (c.role !== 'primary') continue;
      const a = artists.get(c.id) ?? { name: c.name, tracks: [] };
      a.tracks.push(f);
      artists.set(c.id, a);
    }
    for (const g of f.genres) {
      const x = genres.get(g.id) ?? { name: g.name, tracks: [] };
      x.tracks.push(f);
      genres.set(g.id, x);
    }
  }
  const eligible = (kind: 'artist' | 'genre', all: Map<string, { name: string; tracks: TrackFact[] }>, min: number) => {
    const list = [...all.entries()]
      .filter(([, x]) => x.tracks.length >= min && x.tracks.length < facts.length)
      .map(([id, x]) => ({ kind, id, ...x, average: mean(x.tracks.map((t) => t.score)) }))
      .sort((a, b) => b.average - a.average);
    return list.map((x, i) => ({ ...x, rank: i + 1, of: list.length }));
  };
  const pool = [...eligible('artist', artists, MIN_ARTIST), ...eligible('genre', genres, MIN_GENRE)];
  // Shuffled by the day, artists and genres mixed.
  const random = seeded(seed);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  // Past the end, round again: an endless feed asks for as many as it likes.
  const chosen = pool.length === 0 ? [] : Array.from({ length: Math.min(count, pool.length) }, (_, i) => pool[(skip + i) % pool.length]!);
  return chosen.map((s) => {
    const sorted = [...s.tracks].sort((a, b) => b.score - a.score);
    const pick = (f: TrackFact) => ({ id: f.id, title: f.title, score: f.score });
    const findings = discover(s.tracks, { ...(s.kind === 'artist' ? { artistId: s.id } : { genreId: s.id }), limit: 6, hunches: false })
      .filter((f) => f.kind !== 'habit')
      .slice(0, 2);
    return {
      key: `${s.kind}:${s.id}`,
      kind: s.kind,
      name: s.name,
      href: s.kind === 'artist' ? `/artist/${s.id}` : `/genre/${s.id}`,
      rated: s.tracks.length,
      average: s.average,
      rank: s.rank,
      of: s.of,
      best: pick(sorted[0]!),
      weakest: pick(sorted.at(-1)!),
      findings,
      also: alsoOf(s.kind, s.tracks),
    };
  });
}
