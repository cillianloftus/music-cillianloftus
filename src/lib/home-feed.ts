/**
 * The front page's endless feed: after the sections, one page after
 * another of things from the library, as varied as it can make them: an
 * album off the shelves, an album rated song by song, a song, a themed top
 * five (a year, a genre, a label, openers, hidden gems, the gut's misses…),
 * a year in the library, an artist's covers together, a closer look at an
 * artist or genre, something the ratings show. All of it from the rated
 * songs' facts (kept, discover.ts), so a page costs one small lookup for
 * covers.
 *
 * Each visit brings its own seed. Every pool is dealt in a shuffled order
 * and each page takes up where the pages before it stopped, so nothing
 * comes round again until its pool is spent; each page's mix of kinds is
 * drawn afresh, never two of a kind together. Pure, and tested.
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

/** A themed top five. */
export interface FeedList {
  kind: 'list';
  key: string;
  title: string;
  /** A line under the title: what the theme is. */
  note: string;
  href: string | null;
  songs: TrackFact[];
}

/** An album rated song by song, in track order. */
export interface FeedStrip {
  kind: 'strip';
  albumId: string;
  title: string;
  by: string;
  songs: TrackFact[];
  average: number;
}

export interface FeedYear {
  kind: 'year';
  year: string;
  rated: number;
  average: number;
  /** Against the library's average song. */
  gap: number;
  best: TrackFact[];
  albumIds: string[];
}

/** An artist's albums on the shelves, their covers together. */
export interface FeedMosaic {
  kind: 'mosaic';
  artistId: string;
  name: string;
  albumIds: string[];
  rated: number;
  average: number;
}

export type FeedItem =
  | FeedAlbum
  | FeedSong
  | FeedList
  | FeedStrip
  | FeedYear
  | FeedMosaic
  | { kind: 'spotlight'; spotlight: Spotlight }
  | { kind: 'finding'; finding: Finding };

type Kind = FeedItem['kind'];

/** How often each kind turns up, against the others. */
const WEIGHTS: Record<Kind, number> = { album: 1.4, list: 2.2, song: 1.4, strip: 1.1, finding: 0.9, spotlight: 0.7, year: 0.6, mosaic: 0.9 };
export const PAGE_SIZE = 10;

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

/** The kinds of one page, in order: drawn by weight, never two alike together, only kinds that have anything. */
export function pageShape(seed: string, page: number, available: Kind[]): Kind[] {
  const random = seeded(`${seed}:shape:${page}`);
  const out: Kind[] = [];
  for (let i = 0; i < PAGE_SIZE; i++) {
    const choices = available.filter((k) => k !== out.at(-1));
    if (choices.length === 0) break;
    const total = choices.reduce((n, k) => n + WEIGHTS[k], 0);
    let r = random() * total;
    const kind = choices.find((k) => (r -= WEIGHTS[k]) < 0) ?? choices.at(-1)!;
    out.push(kind);
  }
  return out;
}

const year = (date: string | null) => (date && /^\d{4}/.test(date) ? date.slice(0, 4) : null);
const primary = (f: TrackFact) => f.credits.filter((c) => c.role === 'primary');
const byOf = (f: TrackFact) => primary(f).map((c) => c.name).join(', ');
const best = (songs: TrackFact[], n = 5) => [...songs].sort((a, b) => b.score - a.score || a.title.localeCompare(b.title)).slice(0, n);
const minutes = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}`;

/** Every themed top five the library can fill (four songs or more each). */
export function themes(facts: TrackFact[]): FeedList[] {
  const out: FeedList[] = [];
  const add = (key: string, title: string, note: string, href: string | null, songs: TrackFact[], min = 4) => {
    if (songs.length >= min) out.push({ kind: 'list', key, title, note, href, songs: best(songs) });
  };
  const groups = <K>(keyOf: (f: TrackFact) => K[]) => {
    const map = new Map<K, TrackFact[]>();
    // Each song once per group: one producing and executive producing the same
    // song listed it twice in their top five.
    for (const f of facts) for (const k of new Set(keyOf(f))) map.set(k, [...(map.get(k) ?? []), f]);
    return map;
  };

  for (const [y, songs] of groups((f) => (year(f.released) ? [year(f.released)!] : []))) {
    if (songs.length >= 6) add(`year:${y}`, `The best of ${y}`, `${songs.length} songs from ${y} rated`, `/year/${y}`, songs);
  }
  for (const [decade, songs] of groups((f) => (year(f.released) ? [`${year(f.released)!.slice(0, 3)}0s`] : []))) {
    if (songs.length >= 10) add(`decade:${decade}`, `Your ${decade}`, `The best of ${songs.length} songs from the ${decade}`, null, songs);
  }
  const genreNames = new Map(facts.flatMap((f) => f.genres.map((g) => [g.id, g.name] as const)));
  for (const [id, songs] of groups((f) => f.genres.map((g) => g.id))) {
    if (songs.length >= 6) add(`genre:${id}`, `Best of ${genreNames.get(id)}`, `${songs.length} ${genreNames.get(id)} songs rated`, `/genre/${id}`, songs);
  }
  for (const [label, songs] of groups((f) => (f.label ? [f.label] : []))) {
    if (songs.length >= 6) add(`label:${label}`, `Out on ${label}`, `The best of ${songs.length} songs on the label`, null, songs);
  }
  for (const [id, songs] of groups((f) => f.credits.filter((c) => c.role !== 'primary' && /produc/i.test(`${c.role} ${c.label}`)).map((c) => c.id))) {
    const name = songs[0]!.credits.find((c) => c.id === id)?.name;
    if (songs.length >= 5 && name) add(`producer:${id}`, `Produced by ${name}`, `${songs.length} of their productions rated`, `/artist/${id}`, songs);
  }

  add('openers', 'Openers', 'The best first tracks', null, facts.filter((f) => f.position === 1 && (f.size ?? 0) > 3));
  add('closers', 'Closers', 'The best last tracks', null, facts.filter((f) => f.position !== null && f.size !== null && f.size > 3 && f.position === f.size));
  add('short', 'Over in two minutes', 'The best songs under 2:00', null, facts.filter((f) => f.lengthMs !== null && f.lengthMs < 120_000));
  add('long', 'The long ones', 'The best songs over seven minutes', null, facts.filter((f) => f.lengthMs !== null && f.lengthMs > 420_000));
  add('fast', 'Fast', 'The best songs over 140 bpm', null, facts.filter((f) => f.bpm !== null && f.bpm >= 140));
  add('slow', 'Slow', 'The best songs under 80 bpm', null, facts.filter((f) => f.bpm !== null && f.bpm <= 80));
  add('gems', 'Hidden gems', 'Loved here, heard by few: under 5,000 listeners', null, facts.filter((f) => f.listeners !== null && f.listeners < 5_000 && f.score >= 80));
  add('played', 'Loved and played', 'Rated 85 or more, played the most', null, facts.filter((f) => f.score >= 85 && f.plays >= 5).sort((a, b) => b.plays - a.plays).slice(0, 5));
  add('gut-low', 'Your gut sold these short', 'A considered rating well above the first feeling', null, facts.filter((f) => f.gut !== null && f.score - f.gut >= 12));
  add('gut-high', 'Better at first', 'A first feeling well above the considered rating', null, facts.filter((f) => f.gut !== null && f.gut - f.score >= 12));
  add('lyrics', 'The words', 'Highest on lyrics', null, facts.filter((f) => (f.axes.lyrics ?? 0) >= 9));
  add('sound', 'The sound', 'Highest on sound', null, facts.filter((f) => (f.axes.sound ?? 0) >= 9));

  // The gut lists rank by the gap, not the score.
  for (const l of out) {
    if (l.key === 'gut-low') l.songs = [...facts.filter((f) => f.gut !== null && f.score - f.gut >= 12)].sort((a, b) => b.score - b.gut! - (a.score - a.gut!)).slice(0, 5);
    if (l.key === 'gut-high') l.songs = [...facts.filter((f) => f.gut !== null && f.gut - f.score >= 12)].sort((a, b) => b.gut! - b.score - (a.gut! - a.score)).slice(0, 5);
    if (l.key === 'played') l.songs = l.songs.sort((a, b) => b.plays - a.plays);
    if (l.key === 'short' || l.key === 'long') l.note = `${l.note} (${l.songs.map((s) => minutes(s.lengthMs!)).join(', ')})`;
  }
  return out;
}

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
  if (f.plays >= 25) return `Played ${f.plays.toLocaleString('en-GB')} times`;
  if (f.listeners !== null && f.listeners < 2_000) return `Only ${f.listeners.toLocaleString('en-GB')} listeners`;
  if (f.gut !== null && Math.abs(f.gut - f.score) >= 10) return `Your gut said ${Math.round(f.gut)}`;
  if (f.position === 1) return 'Track one';
  return `You rated it ${Math.round(f.score)}`;
}

/** Every pool, dealt in this visit's order. */
function pools(facts: TrackFact[], seed: string) {
  const albums = new Map<string, TrackFact[]>();
  for (const f of facts) {
    if (!f.albumId || f.extra) continue;
    albums.set(f.albumId, [...(albums.get(f.albumId) ?? []), f]);
  }
  const rated = [...albums.entries()].filter(([, songs]) => songs.length >= 3);
  // An album dealt as a cover is not dealt again as a strip: two halves.
  const [asCover, asStrip] = [rated.filter((_, i) => i % 2 === 0), rated.filter(([, s], i) => i % 2 === 1 && s.length >= 5 && s.every((x) => x.position !== null) && new Set(s.map((x) => x.position)).size === s.length)];

  const years = new Map<string, TrackFact[]>();
  for (const f of facts) if (year(f.released)) years.set(year(f.released)!, [...(years.get(year(f.released)!) ?? []), f]);
  const overall = mean(facts.map((f) => f.score));

  const artists = new Map<string, { name: string; albums: Set<string>; songs: TrackFact[] }>();
  for (const f of facts) {
    for (const c of primary(f)) {
      const a = artists.get(c.id) ?? { name: c.name, albums: new Set<string>(), songs: [] };
      if (f.albumId) a.albums.add(f.albumId);
      a.songs.push(f);
      artists.set(c.id, a);
    }
  }

  return {
    album: shuffled(asCover, `${seed}:albums`),
    strip: shuffled(asStrip, `${seed}:strips`),
    song: shuffled(
      facts.filter((f) => f.score >= 80),
      `${seed}:songs`,
    ),
    list: shuffled(themes(facts), `${seed}:lists`),
    finding: shuffled(discover(facts, { limit: 80 }), `${seed}:findings`),
    year: shuffled(
      [...years.entries()].filter(([, songs]) => songs.length >= 8),
      `${seed}:years`,
    ).map(([y, songs]): FeedYear => {
      const top = best(songs, 3);
      const average = mean(songs.map((s) => s.score));
      return { kind: 'year', year: y, rated: songs.length, average, gap: Math.round(average - overall), best: top, albumIds: [...new Set(best(songs, 12).flatMap((s) => (s.albumId ? [s.albumId] : [])))].slice(0, 4) };
    }),
    mosaic: shuffled(
      [...artists.entries()].filter(([, a]) => a.albums.size >= 3),
      `${seed}:mosaics`,
    ),
    overall,
  };
}

/** The item at a place in its pool, going round once the pool is spent. */
const at = <T>(pool: T[], i: number): T | undefined => (pool.length ? pool[i % pool.length] : undefined);

export function feedPage(facts: TrackFact[], seed: string, page: number): FeedItem[] {
  const p = pools(facts, seed);
  const available = (Object.keys(WEIGHTS) as Kind[]).filter((k) => (k === 'spotlight' ? facts.length > 0 : p[k].length > 0));

  // Where each pool stands at this page: what the pages before it took.
  const used: Record<Kind, number> = { album: 0, list: 0, song: 0, strip: 0, finding: 0, spotlight: 0, year: 0, mosaic: 0 };
  for (let q = 0; q < page; q++) for (const k of pageShape(seed, q, available)) used[k]++;

  const random = seeded(`${seed}:${page}`);
  const out: FeedItem[] = [];
  for (const kind of pageShape(seed, page, available)) {
    const i = used[kind]++;
    if (kind === 'album') {
      const [albumId, songs] = at(p.album, i)!;
      const top = best(songs, 1)[0]!;
      const average = mean(songs.map((s) => s.score));
      out.push({ kind, albumId, why: albumWhy(average, top.released, songs.length, random), rated: songs.length, average, best: { id: top.id, title: top.title, score: Math.round(top.score) } });
    } else if (kind === 'strip') {
      const [albumId, songs] = at(p.strip, i)!;
      const inOrder = [...songs].sort((a, b) => a.position! - b.position!);
      out.push({ kind, albumId, title: inOrder[0]!.albumTitle ?? '', by: byOf(inOrder[0]!), songs: inOrder, average: mean(songs.map((s) => s.score)) });
    } else if (kind === 'song') {
      const fact = at(p.song, i)!;
      out.push({ kind, why: songWhy(fact), fact });
    } else if (kind === 'list') out.push(at(p.list, i)!);
    else if (kind === 'finding') out.push({ kind, finding: at(p.finding, i)! });
    else if (kind === 'year') out.push(at(p.year, i)!);
    else if (kind === 'mosaic') {
      const [artistId, a] = at(p.mosaic, i)!;
      // Their best albums first, by the songs rated on each.
      const albumIds = [...a.albums]
        .map((id) => ({ id, avg: mean(a.songs.filter((s) => s.albumId === id).map((s) => s.score)) }))
        .sort((x, y) => y.avg - x.avg)
        .slice(0, 6)
        .map((x) => x.id);
      out.push({ kind, artistId, name: a.name, albumIds, rated: a.songs.length, average: mean(a.songs.map((s) => s.score)) });
    } else if (kind === 'spotlight') {
      const [spotlight] = spotlights(facts, { seed: `${seed}:spots`, count: 1, skip: i });
      if (spotlight) out.push({ kind, spotlight });
    }
  }
  return out;
}

/** The albums whose covers a page shows. */
export function coversWanted(items: FeedItem[]): string[] {
  const ids = items.flatMap((i) => {
    switch (i.kind) {
      case 'album':
      case 'strip':
        return [i.albumId];
      case 'song':
        return i.fact.albumId ? [i.fact.albumId] : [];
      case 'list':
        return i.songs.flatMap((s) => (s.albumId ? [s.albumId] : []));
      case 'year':
      case 'mosaic':
        return i.albumIds;
      default:
        return [];
    }
  });
  return [...new Set(ids)];
}
