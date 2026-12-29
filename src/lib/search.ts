/**
 * Search across artists, albums and songs, and the genres, labels,
 * playlists and descriptors they hang from. Not model-backed: the
 * full-text index (migrations/0008, 0044) finds the names, search-text.ts
 * says how well each answers what was typed, and taste.ts how likely it is
 * to be what the listener is after, by what they rate highest and play most. Fast enough to run per keystroke.
 *
 * Three ways of finding, together:
 *   - a name having every word typed;
 *   - the words shared between a name and whose it is, or the album it is
 *     on: "logic nasty", "haunt you quadeca", "kanye jay z", "quadeca 2022";
 *   - when nothing has them, the words they were probably meant to be.
 */

import { env } from 'cloudflare:workers';
import { releaseGroupsByIds, type ReleaseGroupSummary } from './catalogue';
import { byDay, byHourAndGenres } from './library-cache';
import { hydrateTracks, type TrackResult } from './query/run';
import { asFound, covers, fit, FIT, fold, likely, matchAll, matchAny, matchMost, read, searchable, squash, toMatchQuery, vocabulary, type Typed, type Vocabulary } from './search-text';
import { tasteOf, type Taste } from './taste';

type Kind = 'artist' | 'release_group' | 'recording';

export interface ArtistHit {
  id: string;
  name: string;
  disambiguation: string | null;
  /** Releases credited to them, and their picture or a cover to show beside the name. */
  releases: number;
  image_key: string | null;
  art_key: string | null;
}

/** Somewhere else to go: a genre, a label, a playlist, a descriptor, a year. */
export interface PlaceHit {
  kind: 'Genre' | 'Label' | 'Playlist' | 'Type' | 'Mood' | 'Year';
  name: string;
  href: string;
}

export interface SearchResults {
  query: string;
  /** What was searched for instead, when nothing answered the query as typed. */
  corrected: string | null;
  /** The one answer that stands out, as its page's address: null when none does. */
  top: string | null;
  /** Those with no releases here (names from credits) last, whatever their name. */
  artists: ArtistHit[];
  albums: ReleaseGroupSummary[];
  tracks: TrackResult[];
  places: PlaceHit[];
}

export interface SearchLimits {
  artists: number;
  albums: number;
  tracks: number;
  places: number;
}

const LIMITS: SearchLimits = { artists: 8, albums: 12, tracks: 13, places: 4 };

/** How many matching names the index hands over to be weighed, best first by its own ranking. */
const CANDIDATES = 300;

interface Hit {
  id: string;
  fit: number;
  score: number;
}
type Found = Record<Kind, Hit[]>;

/** What the index gives for each kind: the name matched, the name shown, and what weighs in its favour. */
interface Row {
  id: string;
  matched: string;
  name: string;
  /** Artists: songs of their own (to 25), 0 for one with no releases here. */
  much: number;
  /** Albums and songs: the ids they are credited to, as a JSON list. */
  by: string | null;
  type: string | null;
  heard: number | null;
}

/** The index keeps a squashed copy after a punctuated name (0044): the name alone. */
function indexedName(text: string): string {
  const at = text.lastIndexOf(' ');
  return at > 0 && squash(text.slice(0, at)) === text.slice(at + 1) ? text.slice(0, at) : text;
}

/** What each kind's rows come with, given `h` (entity_id, name) already narrowed. ?1 is the viewer. */
const SHOWN: Record<Kind, string> = {
  artist: `SELECT h.entity_id AS id, h.name AS matched, a.name,
             (SELECT count(*) FROM (SELECT 1 FROM artist_credit c WHERE c.artist_id = a.id AND c.role = 'primary' AND c.entity_type = 'recording' LIMIT 25))
               * EXISTS (SELECT 1 FROM artist_credit c WHERE c.artist_id = a.id AND c.role = 'primary' AND c.entity_type = 'release_group') AS much,
             NULL AS by, NULL AS type, NULL AS heard
           FROM h JOIN artist a ON a.id = h.entity_id`,
  // Bootlegs waiting to be cleared stay out of search, as off artist pages.
  release_group: `SELECT h.entity_id AS id, h.name AS matched, g.title AS name, 0 AS much,
             (SELECT json_group_array(c.artist_id) FROM artist_credit c WHERE c.entity_type = 'release_group' AND c.entity_id = g.id AND c.role = 'primary') AS by,
             g.type, NULL AS heard
           FROM h JOIN release_group g ON g.id = h.entity_id
           WHERE (coalesce(g.official, 1) = 1 OR g.keep_unofficial = 1)`,
  recording: `SELECT h.entity_id AS id, h.name AS matched, e.title AS name, 0 AS much,
             (SELECT json_group_array(c.artist_id) FROM artist_credit c WHERE c.entity_type = 'recording' AND c.entity_id = e.id AND c.role = 'primary') AS by,
             NULL AS type, e.listen_count AS heard
           FROM h JOIN recording e ON e.id = h.entity_id`,
};

/**
 * Names of one kind matching, what is his first: by the index's ranking
 * alone, a short prefix gave its few hundred to strangers before Logic.
 * `mine` is the ids to favour (artists he has rated or plays, albums and
 * songs he plays); albums and songs read their own ratings besides.
 */
function named(kind: Kind, match: string, viewerId: string | null, mine: string[], limit = CANDIDATES): D1PreparedStatement {
  const first =
    kind === 'artist'
      ? // Then artists with music here over names only in the credits.
        `entity_id IN (SELECT value FROM json_each(?4)) DESC, EXISTS (SELECT 1 FROM artist_credit c WHERE c.artist_id = search_index.entity_id AND c.role = 'primary') DESC`
      : `(entity_id IN (SELECT entity_id FROM rating WHERE entity_type = '${kind}' AND user_id = ?1) OR entity_id IN (SELECT value FROM json_each(?4))) DESC`;
  return env.DB.prepare(
    `WITH h AS MATERIALIZED (
       SELECT entity_id, name FROM search_index WHERE search_index MATCH ?2 AND kind = '${kind}' ORDER BY ${first}, rank LIMIT ?3
     ) ${SHOWN[kind]}`,
  ).bind(viewerId, match, limit, JSON.stringify(mine));
}

/** Names exactly as typed, by their own index: the only way to "÷" or "¥$", and sure of a short common title. */
function titled(kind: Kind, text: string, viewerId: string | null): D1PreparedStatement {
  const [table, column] = kind === 'artist' ? ['artist', 'name'] : [kind, 'title'];
  return env.DB.prepare(`WITH h AS (SELECT id AS entity_id, ${column} AS name FROM ${table} WHERE ${column} = ?2 COLLATE NOCASE LIMIT 60) ${SHOWN[kind]}`).bind(viewerId, text);
}

/** Albums or songs whose names match and which are one of these artists' (or, for songs, on one of these albums). */
function within(kind: 'release_group' | 'recording', match: string, of: 'artist' | 'release_group', ids: string[], viewerId: string | null): D1PreparedStatement {
  const theirs =
    of === 'artist'
      ? `EXISTS (SELECT 1 FROM artist_credit c WHERE c.entity_type = '${kind}' AND c.entity_id = s.entity_id AND c.artist_id IN (SELECT value FROM json_each(?3)))`
      : `s.entity_id IN (SELECT t.recording_id FROM release x JOIN track t ON t.release_id = x.id WHERE x.release_group_id IN (SELECT value FROM json_each(?3)))`;
  return env.DB.prepare(
    `WITH h AS MATERIALIZED (
       SELECT s.entity_id, s.name FROM search_index s WHERE s.search_index MATCH ?2 AND s.kind = '${kind}' AND ${theirs} ORDER BY s.rank LIMIT 80
     ) ${SHOWN[kind]}`,
  ).bind(viewerId, match, JSON.stringify(ids));
}

/** Songs two sets of artists are both on, the likeliest ten of each. */
function together(a: string[], b: string[], viewerId: string | null): D1PreparedStatement {
  return env.DB.prepare(
    `WITH h AS MATERIALIZED (
       SELECT DISTINCT c.entity_id, '' AS name FROM artist_credit c
       WHERE c.artist_id IN (SELECT value FROM json_each(?2)) AND c.entity_type = 'recording' AND c.role IN ('primary', 'featured')
         AND EXISTS (SELECT 1 FROM artist_credit o WHERE o.entity_type = 'recording' AND o.entity_id = c.entity_id AND o.role IN ('primary', 'featured')
                     AND o.artist_id <> c.artist_id AND o.artist_id IN (SELECT value FROM json_each(?3)))
       LIMIT 200
     ) ${SHOWN.recording}`,
  ).bind(viewerId, JSON.stringify(a.slice(0, 10)), JSON.stringify(b.slice(0, 10)));
}

/** Albums from a year: by these artists, or by name. */
function fromYear(year: string, by: { artists: string[] } | { match: string }, viewerId: string | null): D1PreparedStatement {
  const from =
    'artists' in by
      ? `SELECT DISTINCT c.entity_id, '' AS name FROM artist_credit c JOIN release_group y ON y.id = c.entity_id
         WHERE c.entity_type = 'release_group' AND c.role = 'primary' AND c.artist_id IN (SELECT value FROM json_each(?2)) AND substr(y.first_release_date, 1, 4) = ?3`
      : `SELECT s.entity_id, s.name FROM search_index s JOIN release_group y ON y.id = s.entity_id
         WHERE s.search_index MATCH ?2 AND s.kind = 'release_group' AND substr(y.first_release_date, 1, 4) = ?3`;
  return env.DB.prepare(`WITH h AS MATERIALIZED (${from} LIMIT 80) ${SHOWN.release_group}`).bind(viewerId, 'artists' in by ? JSON.stringify(by.artists) : by.match, year);
}

const YEAR = /^(?:19|20)\d\d$/;

/** Everything one search reads once, however many readings of the text it tries. */
interface Viewer {
  id: string | null;
  taste: Taste;
}

export async function viewerOf(id: string | null): Promise<Viewer> {
  return { id, taste: await tasteOf(id) };
}

/** How much a hit has going for it beyond its name: the listener's taste, then what there is most of. */
function weight(kind: Kind, row: Row, { taste }: Viewer): number {
  if (kind === 'artist') return taste.artist(row.id) + (row.much ? 2 * Math.log2(1 + row.much) : -16);
  const by = JSON.parse(row.by ?? '[]') as string[];
  if (kind === 'release_group') {
    return taste.album(row.id, by) + (row.type === 'album' || row.type === 'mixtape' ? 6 : row.type === 'ep' || row.type === 'soundtrack' ? 3 : 0);
  }
  return taste.song(row.id, by) + Math.min(5, Math.log10(1 + (row.heard ?? 0)));
}

/** Rows weighed against the words they had to answer; `adjust` for a match partly by its surroundings. */
function weigh(kind: Kind, rows: Row[], typed: Typed, viewer: Viewer, adjust = 0): Hit[] {
  return rows.map((row) => {
    const other = row.matched ? indexedName(row.matched) : row.name;
    // An artist found by another name of theirs counts for a little less than one called it.
    const fitting = Math.max(fit(row.name, typed), other === row.name ? 0 : fit(other, typed) - 4) + adjust;
    return { id: row.id, fit: fitting, score: fitting + weight(kind, row, viewer) };
  });
}

/** Each hit once, at its best, best first. */
function best(...lists: Hit[][]): Hit[] {
  const kept = new Map<string, Hit>();
  for (const hit of lists.flat()) if (!(kept.get(hit.id)?.score! >= hit.score)) kept.set(hit.id, hit);
  return [...kept.values()].sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
}

/** Names that hold some of the typed words, by which words, those holding most first. */
function sharing(rows: { id: string; name: string }[], typed: Typed, strength: (id: string) => number): { mask: number; ids: string[]; complete: boolean }[] {
  const full = (1 << typed.words.length) - 1;
  const groups = new Map<number, { id: string; worth: number; complete: boolean }[]>();
  for (const row of rows) {
    const { mask, whole, complete } = covers(indexedName(row.name), typed);
    if (mask === 0 || mask === full) continue;
    const worth = whole * 10 + (complete ? 15 : 0) + strength(row.id);
    groups.set(mask, [...(groups.get(mask) ?? []), { id: row.id, worth, complete }]);
  }
  return [...groups]
    .map(([mask, held]) => {
      held.sort((a, b) => b.worth - a.worth);
      return { mask, worth: held[0]!.worth, complete: held[0]!.complete, ids: [...new Set(held.map((h) => h.id))].slice(0, 40) };
    })
    .sort((a, b) => b.worth - a.worth)
    .slice(0, 6);
}

/** Everything answering this reading of the text. */
async function find(typed: Typed, viewer: Viewer): Promise<Found> {
  const match = toMatchQuery(typed);
  const { taste } = viewer;
  const mine: Record<Kind, string[]> = { artist: taste.artists, release_group: taste.albums, recording: taste.songs };
  const several = match !== null && typed.words.length > 1;
  const any = several ? matchAny(typed.words) : '';
  // For the words shared out: names having any of them.
  const partly = (kind: 'artist' | 'release_group') =>
    env.DB.prepare(
      `SELECT entity_id AS id, name FROM search_index WHERE search_index MATCH ?1 AND kind = '${kind}'
       ORDER BY entity_id IN (SELECT value FROM json_each(?2)) DESC, rank LIMIT ${CANDIDATES}`,
    ).bind(any, JSON.stringify(mine[kind]));

  const kinds = ['artist', 'release_group', 'recording'] as const;
  const first = await env.DB.batch([
    ...kinds.map((kind) => titled(kind, typed.text, viewer.id)),
    ...(match ? kinds.map((kind) => named(kind, match, viewer.id, mine[kind])) : []),
    ...(several ? [partly('artist'), partly('release_group')] : []),
  ]);
  const rows = (i: number) => (first[i]?.results ?? []) as unknown as Row[];
  const found: Found = {
    artist: best(weigh('artist', [...rows(0), ...rows(3)], typed, viewer)),
    release_group: best(weigh('release_group', [...rows(1), ...rows(4)], typed, viewer)),
    recording: best(weigh('recording', [...rows(2), ...rows(5)], typed, viewer)),
  };
  // One word, or an artist's whole name ("kanye west"): nothing to share out.
  if (!several || (found.artist[0]?.fit ?? 0) >= FIT.reordered) return found;

  // The words shared out between a name and whose it is, or what it is on.
  const full = (1 << typed.words.length) - 1;
  const without = (mask: number): Typed => {
    const words = typed.words.filter((_, i) => !(mask & (1 << i)));
    return { ...typed, text: words.map((w) => w[0]).join(' '), words, squash: squash(words.map((w) => w[0]).join('')) };
  };
  const artists = sharing(rows(6), typed, (id) => 0.6 * taste.artist(id));
  const albums = sharing(rows(7), typed, (id) => 0.4 * taste.album(id)).slice(0, 4);
  const asks: { kind: 'release_group' | 'recording'; statement: D1PreparedStatement; typed: Typed | null; adjust: number }[] = [];
  for (const group of artists) {
    const rest = without(group.mask);
    const adjust = group.complete ? -4 : -10;
    for (const kind of ['release_group', 'recording'] as const) {
      asks.push({ kind, statement: within(kind, matchAll(rest.words), 'artist', group.ids, viewer.id), typed: rest, adjust });
    }
    if (rest.words.length === 1 && YEAR.test(rest.text)) asks.push({ kind: 'release_group', statement: fromYear(rest.text, { artists: group.ids }, viewer.id), typed: null, adjust });
  }
  for (const group of albums) {
    const rest = without(group.mask);
    asks.push({ kind: 'recording', statement: within('recording', matchAll(rest.words), 'release_group', group.ids, viewer.id), typed: rest, adjust: group.complete ? -4 : -14 });
  }
  const pairs = artists.flatMap((a, i) => artists.slice(i + 1).filter((b) => (a.mask & b.mask) === 0 && (a.mask | b.mask) === full).map((b) => [a, b] as const));
  for (const [a, b] of pairs.slice(0, 2)) asks.push({ kind: 'recording', statement: together(a.ids, b.ids, viewer.id), typed: null, adjust: a.complete && b.complete ? 0 : -14 });
  const year = typed.words.findIndex((w) => YEAR.test(w[0]!));
  if (year >= 0) {
    const rest = without(1 << year);
    asks.push({ kind: 'release_group', statement: fromYear(typed.words[year]![0]!, { match: matchAll(rest.words) }, viewer.id), typed: rest, adjust: -2 });
  }
  const answers = asks.length ? await env.DB.batch<Row>(asks.map((a) => a.statement)) : [];
  const more: Record<'release_group' | 'recording', Hit[]> = { release_group: [], recording: [] };
  asks.forEach((ask, i) => {
    const got = answers[i]!.results;
    more[ask.kind].push(
      ...(ask.typed
        ? weigh(ask.kind, got, ask.typed, viewer, ask.adjust)
        : // Nothing left to match by name: found by who and when alone.
          got.map((row) => ({ id: row.id, fit: FIT.whole + ask.adjust, score: FIT.whole + ask.adjust + weight(ask.kind, row, viewer) }))),
    );
  });
  const all: Found = { artist: found.artist, release_group: best(found.release_group, more.release_group), recording: best(found.recording, more.recording) };
  if (typed.words.length < 3 || kinds.some((kind) => (all[kind][0]?.fit ?? 0) >= FIT.loose + 2)) return all;

  // Nothing has them all, nor nearly: names with every word but one ("young sinatra 9").
  const most = await env.DB.batch<Row>(kinds.map((kind) => named(kind, matchMost(typed.words), viewer.id, mine[kind], 60)));
  const loosely = (kind: Kind, i: number) => best(all[kind], weigh(kind, most[i]!.results, typed, viewer, -6));
  return { artist: loosely('artist', 0), release_group: loosely('release_group', 1), recording: loosely('recording', 2) };
}

const count = (found: Found) => found.artist.length + found.release_group.length + found.recording.length;
const strongest = (found: Found) => Math.max(0, ...[found.artist, found.release_group, found.recording].map((list) => list[0]?.score ?? 0));

/** The library's words, read whole once a day (every entry of the index), for putting typos right. */
export function searchWords(): Promise<Vocabulary> {
  return byDay('search-words:v1', async () => {
    const last = (await env.DB.prepare(`SELECT max(rowid) AS m FROM search_index`).first<number>('m')) ?? 0;
    const names: string[] = [];
    // In parts, so no one answer is too large.
    for (let from = 0; from < last; from += 50_000) {
      const { results } = await env.DB.prepare(`SELECT name FROM search_index WHERE rowid > ? AND rowid <= ?`)
        .bind(from, from + 50_000)
        .all<{ name: string }>();
      for (const r of results) names.push(indexedName(r.name));
    }
    return vocabulary(names);
  });
}

/** Genres (and their other names), labels and descriptors: short lists, read together once an hour. */
function shelves(): Promise<PlaceHit[]> {
  return byHourAndGenres('search-places:v1', async () => {
    const { results } = await env.DB.prepare(
      `SELECT 'Genre' AS kind, name, '/genre/' || id AS href FROM genre
       UNION ALL SELECT 'Genre', x.name, '/genre/' || x.genre_id FROM genre_alias x
       UNION ALL SELECT 'Label', l.name, '/label/' || l.id FROM label l WHERE EXISTS (SELECT 1 FROM release_label r WHERE r.label_id = l.id)
       UNION ALL SELECT CASE d.facet WHEN 'mood' THEN 'Mood' ELSE 'Type' END, d.name, '/descriptor/' || d.id FROM descriptor d
                 WHERE EXISTS (SELECT 1 FROM album_descriptor a WHERE a.descriptor_id = d.id)`,
    ).all<PlaceHit>();
    return results;
  });
}

/** Genres, labels, playlists and descriptors by name, and a year typed as one; each with how well it fits. */
async function places(typed: Typed): Promise<(PlaceHit & { fit: number })[]> {
  if (typed.words.length === 0) return [];
  const [kept, playlists] = await Promise.all([
    shelves(),
    env.DB.prepare(`SELECT 'Playlist' AS kind, name, '/playlist/' || id AS href FROM definition`).all<PlaceHit>(),
  ]);
  const year = typed.text.trim();
  const years: PlaceHit[] =
    YEAR.test(year) && Number(year) <= new Date().getUTCFullYear() ? [{ kind: 'Year', name: year, href: `/year/${year}` }] : [];
  const seen = new Set<string>();
  return [...years, ...playlists.results, ...kept]
    .map((p) => ({ ...p, fit: fit(p.name, typed) }))
    .filter((p) => p.fit > FIT.loose && !(p.fit <= FIT.prefix && typed.squash.length < 3))
    .sort((a, b) => b.fit - a.fit || a.name.length - b.name.length)
    .filter((p) => !seen.has(p.href) && seen.add(p.href));
}

export async function search(input: string, viewerId: string | null, limits: SearchLimits = LIMITS): Promise<SearchResults> {
  const query = input.trim();
  const nothing: SearchResults = { query, corrected: null, top: null, artists: [], albums: [], tracks: [], places: [] };
  if (!searchable(query)) return nothing;

  const viewer = await viewerOf(viewerId);
  const typed = read(query);
  let [found, elsewhere] = await Promise.all([find(typed, viewer), places(typed)]);

  // Nothing as typed: the words it was probably meant to be. And where only
  // strangers' songs answer to it, an artist of his it is a slip for ("logik"
  // may be somebody's song; Logic is who was meant).
  let meant: Typed | null = null;
  const none = count(found) === 0 && elsewhere.length === 0;
  const sure = found.artist.length > 0 || elsewhere.length > 0 || strongest(found) > FIT.exact + 10;
  if (none || !sure) {
    const guess = likely(typed, await searchWords());
    if (guess && none) {
      [found, elsewhere] = await Promise.all([find(guess.typed, viewer), places(guess.typed)]);
      // With a word given up on, only what is called the rest: not everything with a word of it.
      if (guess.dropped) for (const kind of ['artist', 'release_group', 'recording'] as const) found[kind] = found[kind].filter((h) => h.fit >= FIT.starts);
      if (count(found) + elsewhere.length > 0) meant = guess.typed;
    } else if (guess) {
      const theirs = (await find(guess.typed, viewer)).artist.filter((a) => a.fit >= FIT.starts && viewer.taste.knows(a.id));
      found = { ...found, artist: theirs.map((a) => ({ ...a, fit: a.fit - 30, score: a.score - 30 })) };
    }
  }

  // Searching for an artist should find their records too, not only titles
  // that happen to contain the name: the top artists' albums follow the
  // title matches.
  const leading = found.artist[0];
  const topArtists = found.artist.slice(0, 2).map((a) => a.id);
  // The artist's name typed whole ("quadeca"), and nothing else more likely by that
  // name ("igor"): it is them being looked for, so their records lead, the best loved
  // first, and their best loved songs join any titles that match. Typed in part, titles containing the
  // words come first.
  const isThem = leading !== undefined && leading.fit >= FIT.reordered && leading.score + 8 >= Math.max(found.release_group[0]?.score ?? 0, found.recording[0]?.score ?? 0);
  const titleMatches = found.release_group.map((a) => a.id);
  const { taste } = viewer;
  const [byArtist, theirSongs] = await Promise.all([
    (async () => {
      if (!topArtists.length) return [];
      const { results } = await env.DB.prepare(
        `SELECT c.entity_id AS id, max(c.artist_id = ?2) AS first, max(g.type IN ('album', 'mixtape')) AS main, max(g.first_release_date) AS released
         FROM artist_credit c JOIN release_group g ON g.id = c.entity_id
         WHERE c.entity_type = 'release_group' AND c.role = 'primary'
           AND c.artist_id IN (SELECT value FROM json_each(?1))
           AND (coalesce(g.official, 1) = 1 OR g.keep_unofficial = 1)
         GROUP BY c.entity_id`,
      )
        .bind(JSON.stringify(topArtists), topArtists[0])
        .all<{ id: string; first: number; main: number; released: string | null }>();
      // The best loved first; those not heard yet newest first.
      const loved = new Map(results.map((r) => [r.id, taste.album(r.id)]));
      return results
        .sort((x, y) => y.first - x.first || y.main - x.main || loved.get(y.id)! - loved.get(x.id)! || (y.released ?? '').localeCompare(x.released ?? ''))
        .slice(0, limits.albums)
        .map((r) => r.id);
    })(),
    (async () => {
      if (!isThem || !viewerId) return [];
      const { results } = await env.DB.prepare(
        `SELECT DISTINCT r.id, r.title FROM artist_credit c JOIN recording r ON r.id = c.entity_id
         WHERE c.artist_id = ?1 AND c.entity_type = 'recording' AND c.role = 'primary'`,
      )
        .bind(leading.id)
        .all<{ id: string; title: string }>();
      // A song once, whichever of its versions is loved best (the single's, the album's).
      const said = new Set<string>();
      return results
        .map((r) => ({ ...r, worth: taste.song(r.id) }))
        .filter((r) => r.worth > 0)
        .sort((x, y) => y.worth - x.worth || (x.id < y.id ? -1 : 1))
        .filter((r) => !said.has(squash(r.title)) && said.add(squash(r.title)))
        .slice(0, 5)
        .map((r) => r.id);
    })(),
  ]);
  const albumIds = [...new Set(isThem ? [...byArtist, ...titleMatches] : [...titleMatches, ...byArtist])].slice(0, limits.albums);
  const trackIds = [...new Set([...found.recording.slice(0, limits.tracks - theirSongs.length).map((t) => t.id), ...theirSongs])];
  const artistIds = found.artist.slice(0, limits.artists).map((a) => a.id);

  const [artistRows, albums, tracks] = await Promise.all([
    env.DB.prepare(
      `SELECT a.id, a.name, a.disambiguation,
              (SELECT count(*) FROM artist_credit c JOIN release_group g ON g.id = c.entity_id
               WHERE c.artist_id = a.id AND c.entity_type = 'release_group' AND c.role = 'primary'
                 AND (coalesce(g.official, 1) = 1 OR g.keep_unofficial = 1)) AS releases,
              (SELECT i.key FROM artist_image i WHERE i.artist_id = a.id AND i.hidden = 0 ORDER BY i.position, i.key LIMIT 1) AS image_key,
              (SELECT r.art_key FROM artist_credit c
               JOIN v_release_group_canonical gc ON gc.release_group_id = c.entity_id
               JOIN release r ON r.id = gc.release_id
               JOIN release_group g ON g.id = c.entity_id
               WHERE c.artist_id = a.id AND c.entity_type = 'release_group' AND c.role = 'primary' AND r.art_key IS NOT NULL
               ORDER BY g.first_release_date DESC LIMIT 1) AS art_key
       FROM artist a WHERE a.id IN (SELECT value FROM json_each(?))`,
    )
      .bind(JSON.stringify(artistIds))
      .all<ArtistHit>(),
    releaseGroupsByIds(albumIds, viewerId),
    hydrateTracks(trackIds, viewerId),
  ]);

  const inOrder = <T extends { id: string }>(ids: string[], rows: T[]) => {
    const at = new Map(ids.map((id, i) => [id, i]));
    return rows.sort((a, b) => at.get(a.id)! - at.get(b.id)!);
  };

  // The answer that stands out: named as typed, or starting so. An artist counts for
  // a little more than a record named after them; a genre typed whole for more than a
  // stranger's song.
  const stands = [
    ...(leading ? [{ href: `/artist/${leading.id}`, fit: leading.fit, score: leading.score + 8 }] : []),
    ...found.release_group.slice(0, 1).map((a) => ({ href: `/album/${a.id}`, fit: a.fit, score: a.score })),
    ...found.recording.slice(0, 1).map((t) => ({ href: `/track/${t.id}`, fit: t.fit, score: t.score })),
    ...elsewhere.slice(0, 1).map((p) => ({ href: p.href, fit: p.fit, score: p.fit >= FIT.exact - 1 ? p.fit + 12 : 0 })),
  ]
    .filter((s) => s.fit >= FIT.loose)
    .sort((a, b) => b.score - a.score);

  const results = {
    artists: inOrder(artistIds, artistRows.results).sort((a, b) => Number(a.releases === 0) - Number(b.releases === 0)),
    albums: inOrder(albumIds, albums),
    tracks: inOrder(trackIds, tracks),
    places: elsewhere.slice(0, limits.places).map(({ kind, name, href }) => ({ kind, name, href })),
  };
  const top = stands[0]?.href ?? null;
  // Said in the spelling the best answer has.
  const whose = (item: { title: string; credits: { name: string }[] }) => [item.title, ...item.credits.map((c) => c.name)].join(' ');
  const answers: [string, string][] = [
    ...results.artists.map((a): [string, string] => [`/artist/${a.id}`, a.name]),
    ...results.albums.map((a): [string, string] => [`/album/${a.id}`, whose(a)]),
    ...results.tracks.map((t): [string, string] => [`/track/${t.id}`, whose(t)]),
    ...results.places.map((p): [string, string] => [p.href, p.name]),
  ];
  const corrected = meant ? asFound(meant, (answers.find(([href]) => href === top) ?? answers[0])?.[1] ?? '') : null;
  return { query, corrected: corrected === null || fold(corrected) === fold(query) ? null : corrected, top, ...results };
}

export { editDistance, MIN_QUERY_LENGTH, searchable, squash, toMatchQuery } from './search-text';
