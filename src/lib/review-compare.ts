/**
 * What the review queue shows of a pair, to tell at a glance whether two
 * things are one (12 Dec, Cillian: "I need way more info to compare stuff
 * and infer what's identical, what should be merged, what's a version").
 * Each pair gets its two sides in one table, row by row, the rows that
 * differ marked; albums get their tracklists lined up song against song;
 * and a suggested answer with its reasons, which the page offers first.
 *
 * The weighing (alignTracks, albumVerdict, songVerdict, artistVerdict) is
 * apart from the database and tested on its own; compareAll reads a page
 * of pairs in one batch.
 */

import { env } from 'cloudflare:workers';
import type { Anomaly } from './review';
import { formatDuration } from './format';
import { splitVersion } from './versions';
import { normaliseName } from './text';
import { byLibraryMap } from './library-cache';

/** What the evidence points to. */
export type Verdict = 'identical' | 'edition' | 'version' | 'different' | 'unsure';

export interface Reason {
  text: string;
  /** For the two being one thing, or against it. */
  sign: 'same' | 'differs';
}

/** One row of the table: a label and each side's value. */
export interface CompareRow {
  label: string;
  a: string;
  b: string;
  /** Links, where the value leads somewhere (the albums a song is on). */
  aHref?: string | null;
  bHref?: string | null;
}

export interface Side {
  id: string;
  title: string;
  href: string;
  art: string | null;
  artKind: 'cover' | 'picture' | null;
  source: string;
  mbid: string | null;
  /** For two songs: who it is by and how long, to find its words. */
  artist?: string | null;
  lengthMs?: number | null;
}

export interface TrackRow {
  a: { position: string; title: string; length: string | null } | null;
  b: { position: string; title: string; length: string | null } | null;
  /** How the two were matched, when they were. */
  match: 'record' | 'isrc' | 'title' | 'version' | null;
}

export interface Comparison {
  verdict: Verdict;
  /** The evidence leaves no real doubt: safe to answer with the rest of the sure ones. */
  sure: boolean;
  reasons: Reason[];
  a: Side;
  b: Side;
  rows: CompareRow[];
  tracks?: TrackRow[];
}

/**
 * The answer a verdict suggests for a pair of this kind (the review page's
 * first button, and what the overnight pass gives the sure ones).
 */
export function suggestedIntent(kind: string, verdict: Verdict): string | null {
  const map: Partial<Record<Verdict, string>> =
    kind === 'near_duplicate_release_group'
      ? { identical: 'same_identical', edition: 'same', different: 'dismiss' }
      : { identical: 'same', version: 'link_work', different: 'dismiss' };
  const intent = map[verdict] ?? null;
  // Linking as versions is for songs only.
  if (intent === 'link_work' && kind !== 'version_of_recording' && kind !== 'near_duplicate_recording') return null;
  return intent;
}

// ---------------------------------------------------------------------------
// Weighing, apart from the database.

export interface TrackFact {
  position: string;
  title: string;
  length_ms: number | null;
  recording_id: string;
  isrc: string | null;
}

const seconds = (ms: number) => Math.round(ms / 1000);
const songKey = (title: string) => splitVersion(title).song;
const versionOf = (title: string) => splitVersion(title).version?.toLowerCase() ?? null;
const close = (x: number | null, y: number | null, within: number) => x === null || y === null || Math.abs(x - y) <= within;

/**
 * Two tracklists lined up: each of A's songs beside the one on B that is
 * the same record, then the same ISRC, then the same title (versions aside)
 * and length within three seconds, then the same song in another version.
 * B's songs with no partner follow, in their order.
 */
export function alignTracks(a: TrackFact[], b: TrackFact[]): TrackRow[] {
  const used = new Set<number>();
  const take = (test: (y: TrackFact) => boolean) => {
    const i = b.findIndex((y, j) => !used.has(j) && test(y));
    if (i >= 0) used.add(i);
    return i;
  };
  const show = (t: TrackFact) => ({ position: t.position, title: t.title, length: formatDuration(t.length_ms) });
  const rows: TrackRow[] = [];
  const pending: { x: TrackFact; row: TrackRow }[] = [];
  // The strongest matches first, across the whole list, so a weak one never takes a partner a strong one needed.
  const passes: [TrackRow['match'], (x: TrackFact, y: TrackFact) => boolean][] = [
    ['record', (x, y) => x.recording_id === y.recording_id],
    ['isrc', (x, y) => x.isrc !== null && x.isrc === y.isrc],
    ['title', (x, y) => songKey(x.title) === songKey(y.title) && versionOf(x.title) === versionOf(y.title) && close(x.length_ms, y.length_ms, 3000)],
    ['version', (x, y) => songKey(x.title) === songKey(y.title)],
  ];
  for (const x of a) pending.push({ x, row: { a: show(x), b: null, match: null } });
  for (const [match, test] of passes) {
    for (const p of pending) {
      if (p.row.match) continue;
      const i = take((y) => test(p.x, y));
      if (i >= 0) {
        p.row.b = show(b[i]!);
        p.row.match = match;
      }
    }
  }
  rows.push(...pending.map((p) => p.row));
  b.forEach((y, j) => {
    if (!used.has(j)) rows.push({ a: null, b: show(y), match: null });
  });
  return rows;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export interface AlbumFacts {
  title: string;
  type: string | null;
  artists: string[];
  date: string | null;
  barcodes: string[];
  tracks: TrackFact[];
}

/** A verdict, whether it is sure, and why. */
export interface Weighed {
  verdict: Verdict;
  sure: boolean;
  reasons: Reason[];
}

export function albumVerdict(a: AlbumFacts, b: AlbumFacts, rows: TrackRow[]): Weighed {
  const reasons: Reason[] = [];
  const shared = rows.filter((r) => r.match && r.match !== 'version').length;
  const versions = rows.filter((r) => r.match === 'version').length;
  const nA = a.tracks.length;
  const nB = b.tracks.length;
  const fewer = Math.min(nA, nB);
  const sharedBarcode = a.barcodes.find((code) => b.barcodes.includes(code));
  if (sharedBarcode) reasons.push({ text: `Same barcode (${sharedBarcode}): one release`, sign: 'same' });

  const artistsMeet = a.artists.some((x) => b.artists.map(normaliseName).includes(normaliseName(x)));
  if (!artistsMeet && a.artists.length && b.artists.length) reasons.push({ text: 'Credited to different artists', sign: 'differs' });

  // In order: the songs both have run in the same sequence on each.
  const order = rows.filter((r) => r.a && r.b && r.match && r.match !== 'version');
  const inOrder = order.every((r, i) => i === 0 || Number.parseInt(r.b!.position) >= Number.parseInt(order[i - 1]!.b!.position));
  const totalA = a.tracks.reduce((s, t) => s + (t.length_ms ?? 0), 0);
  const totalB = b.tracks.reduce((s, t) => s + (t.length_ms ?? 0), 0);
  const gap = Math.abs(totalA - totalB);

  if (nA === 0 || nB === 0) {
    reasons.push({ text: nA === 0 && nB === 0 ? 'Neither has a tracklist' : 'One has no tracklist', sign: 'differs' });
    return { verdict: sharedBarcode ? 'identical' : 'unsure', sure: false, reasons };
  }
  if (shared === nA && shared === nB) {
    reasons.push({ text: shared === 1 ? 'The same song' : `The same ${shared} songs${inOrder ? ', in the same order' : ', in another order'}`, sign: 'same' });
    if (totalA && totalB) reasons.push({ text: gap <= 5000 ? 'Running times match' : `Running times ${seconds(gap)} s apart`, sign: gap <= 5000 ? 'same' : 'differs' });
    if (a.type && b.type && a.type !== b.type) reasons.push({ text: `Filed as ${a.type} and ${b.type}`, sign: 'differs' });
    // Folding into one edition is sure only on a shared barcode: two countries' issues may differ in cover alone.
    const one = artistsMeet || !a.artists.length || !b.artists.length;
    return { verdict: one ? 'identical' : 'unsure', sure: one && Boolean(sharedBarcode), reasons };
  }
  if (shared === fewer) {
    const [small, big] = nA <= nB ? ['A', 'B'] : ['B', 'A'];
    reasons.push({ text: `All ${plural(fewer, 'song')} of ${small} are on ${big}, which has ${Math.max(nA, nB) - fewer} more`, sign: 'same' });
    return { verdict: artistsMeet ? 'edition' : 'unsure', sure: artistsMeet && fewer >= 4 && inOrder, reasons };
  }
  const share = shared / fewer;
  reasons.push({ text: `${shared} of ${plural(fewer, 'song')} shared${versions ? `, ${plural(versions, 'other version')}` : ''}`, sign: share >= 0.7 ? 'same' : 'differs' });
  if (share >= 0.7) return { verdict: artistsMeet ? 'edition' : 'unsure', sure: false, reasons };
  if (share < 0.3 && !sharedBarcode) return { verdict: 'different', sure: shared === 0 && versions === 0, reasons };
  return { verdict: 'unsure', sure: false, reasons };
}

export interface SongFacts {
  title: string;
  artists: string[];
  length_ms: number | null;
  isrc: string | null;
  work_id: string | null;
  genius_url: string | null;
  is_live: number | null;
  writers: string[];
}

/**
 * Two songs: one record entered twice, another version of one song (a
 * remix, a live take, an edit), or two songs that share a name.
 */
export function songVerdict(a: SongFacts, b: SongFacts, { versionPair = false } = {}): Weighed {
  const reasons: Reason[] = [];
  const sameIsrc = a.isrc !== null && a.isrc === b.isrc;
  if (sameIsrc) reasons.push({ text: `Same ISRC (${a.isrc}): the same recording`, sign: 'same' });
  else if (a.isrc && b.isrc) reasons.push({ text: 'Different ISRCs (a re-release can carry a new one)', sign: 'differs' });

  const sameWork = a.work_id !== null && a.work_id === b.work_id;
  if (sameWork) reasons.push({ text: 'The same composition on MusicBrainz', sign: 'same' });
  if (a.genius_url && a.genius_url === b.genius_url) reasons.push({ text: 'The same song on Genius', sign: 'same' });

  const vA = versionOf(a.title);
  const vB = versionOf(b.title);
  const sameStem = songKey(a.title) === songKey(b.title);
  const cap = (x: string) => x.charAt(0).toUpperCase() + x.slice(1);
  if (vA !== vB) {
    // In a version pair the version words are the point, not a mark against.
    const which = vA && vB ? `Versions differ: ${vA}, ${vB}` : `${vA ? 'A' : 'B'} is the ${vA ?? vB}`;
    reasons.push({ text: cap(which), sign: versionPair ? 'same' : 'differs' });
  }
  if (a.is_live !== null && b.is_live !== null && a.is_live !== b.is_live) reasons.push({ text: 'One is live', sign: 'differs' });

  const gap = a.length_ms !== null && b.length_ms !== null ? Math.abs(a.length_ms - b.length_ms) : null;
  if (gap !== null) {
    reasons.push({
      text: gap <= 2000 ? 'Lengths match' : `Lengths ${seconds(gap)} s apart${gap > 15000 ? ': an edit, an extended or a live take?' : ''}`,
      sign: gap <= 3000 ? 'same' : 'differs',
    });
  }
  const artistsMeet = a.artists.some((x) => b.artists.map(normaliseName).includes(normaliseName(x)));
  if (versionPair && sameStem && artistsMeet) reasons.push({ text: 'Same song title, same artist', sign: 'same' });
  if (!artistsMeet && a.artists.length && b.artists.length) reasons.push({ text: 'Credited to different artists', sign: 'differs' });
  const writersMeet = a.writers.some((x) => b.writers.includes(x));
  if (a.writers.length && b.writers.length) {
    reasons.push({ text: writersMeet ? 'Writers in common' : 'No writer in common', sign: writersMeet ? 'same' : 'differs' });
  }

  const strangers = !artistsMeet && !sameWork && !writersMeet && a.writers.length > 0 && b.writers.length > 0;
  if (sameIsrc) return { verdict: 'identical', sure: !versionPair && (gap === null || gap <= 2000), reasons };
  if (versionPair) {
    // Is the second another take of the first, or a different song with a like name?
    // Sure: one composition, or the same song name by the same artist with a version named on one
    // only ("Killer" and "Killer (Remix)"), unless both have writers and none in common.
    const writersApart = a.writers.length > 0 && b.writers.length > 0 && !writersMeet;
    const named = (vA === null) !== (vB === null);
    if (sameWork || writersMeet || (sameStem && artistsMeet)) {
      return { verdict: 'version', sure: sameWork || (sameStem && artistsMeet && (writersMeet || (named && !writersApart))), reasons };
    }
    if (a.writers.length && b.writers.length && !writersMeet && !artistsMeet) return { verdict: 'different', sure: strangers, reasons };
    return { verdict: 'unsure', sure: false, reasons };
  }
  if (vA !== vB || (a.is_live !== null && b.is_live !== null && a.is_live !== b.is_live)) return { verdict: 'version', sure: false, reasons };
  if (sameStem && (artistsMeet || sameWork) && gap !== null && gap <= 3000) return { verdict: 'identical', sure: false, reasons };
  if (!artistsMeet && !sameWork && !writersMeet) return { verdict: 'different', sure: strangers, reasons };
  if (sameStem && gap !== null && gap > 15000) return { verdict: 'version', sure: false, reasons };
  return { verdict: 'unsure', sure: false, reasons };
}

export interface ArtistFacts {
  mbid: string | null;
  disambiguation: string | null;
  area: string | null;
  begin: string | null;
  collaborators: string[];
  genres: string[];
}

export function artistVerdict(a: ArtistFacts, b: ArtistFacts): Weighed {
  const reasons: Reason[] = [];
  if (a.mbid && b.mbid) reasons.push({ text: 'MusicBrainz lists them as two artists', sign: 'differs' });
  if (a.disambiguation && b.disambiguation && normaliseName(a.disambiguation) !== normaliseName(b.disambiguation)) {
    reasons.push({ text: `Described apart: ${a.disambiguation}; ${b.disambiguation}`, sign: 'differs' });
  }
  if (a.area && b.area) reasons.push({ text: a.area === b.area ? `Both from ${a.area}` : `From ${a.area} and ${b.area}`, sign: a.area === b.area ? 'same' : 'differs' });
  if (a.begin && b.begin && a.begin !== b.begin) reasons.push({ text: `Begin ${a.begin} and ${b.begin}`, sign: 'differs' });
  const together = a.collaborators.filter((x) => b.collaborators.includes(x));
  if (together.length) reasons.push({ text: `Both work with ${together.slice(0, 3).join(', ')}${together.length > 3 ? ` and ${together.length - 3} more` : ''}`, sign: 'same' });
  else if (a.collaborators.length && b.collaborators.length) reasons.push({ text: 'No one they both work with', sign: 'differs' });
  const genres = a.genres.filter((g) => b.genres.includes(g));
  if (a.genres.length && b.genres.length) {
    reasons.push({ text: genres.length ? `Both ${genres.slice(0, 2).join(', ')}` : 'No genre in common', sign: genres.length ? 'same' : 'differs' });
  }

  const against = reasons.filter((r) => r.sign === 'differs').length;
  const forIt = reasons.filter((r) => r.sign === 'same').length;
  const described = Boolean(a.disambiguation && b.disambiguation && normaliseName(a.disambiguation) !== normaliseName(b.disambiguation));
  if (a.mbid && b.mbid && together.length < 2) return { verdict: 'different', sure: described && together.length === 0, reasons };
  if (together.length >= 2 && against <= 1) return { verdict: 'identical', sure: false, reasons };
  if (against >= 2 && forIt === 0) return { verdict: 'different', sure: false, reasons };
  return { verdict: 'unsure', sure: false, reasons };
}

// ---------------------------------------------------------------------------
// Reading a page of pairs.

type Row = Record<string, unknown>;
const list = (v: unknown): string[] => {
  try {
    return (JSON.parse(String(v ?? '[]')) as (string | null)[]).filter((x): x is string => Boolean(x));
  } catch {
    return [];
  }
};
const text = (v: unknown) => (v == null ? '' : String(v));
const TYPE_NAMES: Record<string, string> = { album: 'Album', ep: 'EP', single: 'Single', compilation: 'Compilation', live: 'Live', soundtrack: 'Soundtrack', mixtape: 'Mixtape', remix: 'Remix', demo: 'Demo', broadcast: 'Broadcast', other: 'Other' };
const SOURCES: Record<string, string> = { musicbrainz: 'MusicBrainz', spotify: 'Spotify', discogs: 'Discogs', files: 'Your files', manual: 'By hand' };

/** Every pair of the page compared, by anomaly id. Singles are left to the page as before. */
export async function compareAll(anomalies: Anomaly[]): Promise<Map<string, Comparison>> {
  const pairs = anomalies.filter((a) => a.entity_b !== null);
  const ids = (type: string) => JSON.stringify([...new Set(pairs.filter((a) => a.entity_type === type).flatMap((a) => [a.entity_a, a.entity_b!]))]);
  const out = new Map<string, Comparison>();
  if (pairs.length === 0) return out;

  const [[groupRows, editionRows, trackRows, songRows, songAlbumRows, artistAlbumRows], artistFacts] = await Promise.all([env.DB.batch([
    // Albums: their facts, and the edition the score comes from.
    env.DB.prepare(
      `SELECT g.id, g.title, g.type, g.source, g.mbid, g.spotify_id, g.first_release_date AS date, g.genius_url,
              (SELECT json_group_array(coalesce(c.credited_as, a.name)) FROM artist_credit c JOIN artist a ON a.id = c.artist_id
               WHERE c.entity_type = 'release_group' AND c.entity_id = g.id AND c.role = 'primary') AS artists,
              (SELECT k.release_id FROM v_release_group_canonical k WHERE k.release_group_id = g.id) AS canonical,
              (SELECT x.art_key FROM v_release_group_canonical k JOIN release x ON x.id = k.release_id WHERE k.release_group_id = g.id) AS art,
              (SELECT count(*) FROM rating r WHERE r.entity_type = 'release_group' AND r.entity_id = g.id) AS ratings
       FROM release_group g WHERE g.id IN (SELECT value FROM json_each(?1))`,
    ).bind(ids('release_group')),
    env.DB.prepare(
      `SELECT x.release_group_id AS group_id, x.id, x.title, x.date, x.country, x.label, x.format, x.barcode, x.packaging,
              (SELECT count(*) FROM track t WHERE t.release_id = x.id) AS tracks
       FROM release x WHERE x.release_group_id IN (SELECT value FROM json_each(?1)) ORDER BY x.date`,
    ).bind(ids('release_group')),
    env.DB.prepare(
      `SELECT k.release_group_id AS group_id, t.disc, t.position, coalesce(t.title_on_release, r.title) AS title, r.length_ms, r.id AS recording_id, r.isrc
       FROM v_release_group_canonical k JOIN track t ON t.release_id = k.release_id JOIN recording r ON r.id = t.recording_id
       WHERE k.release_group_id IN (SELECT value FROM json_each(?1)) ORDER BY t.disc, t.position`,
    ).bind(ids('release_group')),
    // Songs.
    env.DB.prepare(
      `SELECT r.id, r.title, r.source, r.mbid, r.spotify_id, r.length_ms, r.isrc, r.work_id, r.genius_url, r.is_live, r.is_instrumental, r.explicit, r.bpm,
              r.first_release_date AS date, (SELECT w.title FROM work w WHERE w.id = r.work_id) AS work,
              (SELECT json_group_array(coalesce(c.credited_as, a.name)) FROM artist_credit c JOIN artist a ON a.id = c.artist_id
               WHERE c.entity_type = 'recording' AND c.entity_id = r.id AND c.role = 'primary') AS artists,
              (SELECT json_group_array(coalesce(c.credited_as, a.name)) FROM artist_credit c JOIN artist a ON a.id = c.artist_id
               WHERE c.entity_type = 'recording' AND c.entity_id = r.id AND c.role = 'featured') AS featured,
              (SELECT json_group_array(DISTINCT coalesce(c.credited_as, a.name)) FROM artist_credit c JOIN artist a ON a.id = c.artist_id
               WHERE c.entity_type = 'recording' AND c.entity_id = r.id AND c.role IN ('writer', 'composer', 'lyricist')) AS writers,
              (SELECT json_group_array(DISTINCT coalesce(c.credited_as, a.name)) FROM artist_credit c JOIN artist a ON a.id = c.artist_id
               WHERE c.entity_type = 'recording' AND c.entity_id = r.id AND c.role IN ('producer', 'remixer')) AS producers,
              (SELECT count(*) FROM rating x WHERE x.entity_type = 'recording' AND x.entity_id = r.id) AS ratings,
              (SELECT count(*) FROM play p WHERE p.recording_id = r.id AND p.counted = 1) AS plays,
              (SELECT count(*) FROM file f WHERE f.recording_id = r.id AND f.audio_key IS NOT NULL) AS files
       FROM recording r WHERE r.id IN (SELECT value FROM json_each(?1))`,
    ).bind(ids('recording')),
    env.DB.prepare(
      `SELECT DISTINCT t.recording_id, g.id, g.title, g.type, substr(g.first_release_date, 1, 4) AS year, x.art_key
       FROM track t JOIN release x ON x.id = t.release_id JOIN release_group g ON g.id = x.release_group_id
       WHERE t.recording_id IN (SELECT value FROM json_each(?1))`,
    ).bind(ids('recording')),
    env.DB.prepare(
      `SELECT c.artist_id, g.id, g.title, g.type, substr(g.first_release_date, 1, 4) AS year
       FROM artist_credit c JOIN release_group g ON g.id = c.entity_id
       WHERE c.entity_type = 'release_group' AND c.role = 'primary' AND c.artist_id IN (SELECT value FROM json_each(?1))
       ORDER BY g.first_release_date`,
    ).bind(ids('artist')),
  ]),
    // Artists: kept per artist for this library state (review sides are
    // asked for again as pairs are answered); their collaborators walk
    // every credit on 80 songs, about 1,000 rows an artist.
    byLibraryMap('review-artist:v1', null, JSON.parse(ids('artist')) as string[], async (missing) => {
      if (missing.length === 0) return {};
      const { results } = await env.DB.prepare(
      `SELECT a.id, a.name AS title, a.source, a.mbid, a.spotify_id, a.disambiguation, a.area, a.kind, substr(a.begin_date, 1, 4) AS begin,
              (SELECT i.key FROM artist_image i WHERE i.artist_id = a.id AND NOT i.hidden ORDER BY i.position LIMIT 1) AS art,
              (SELECT count(*) FROM artist_credit c WHERE c.artist_id = a.id AND c.entity_type = 'recording') AS songs,
              (SELECT json_group_array(role || ':' || n) FROM (SELECT c.role, count(*) AS n FROM artist_credit c WHERE c.artist_id = a.id AND c.entity_type = 'recording' GROUP BY c.role ORDER BY n DESC LIMIT 4)) AS roles,
              (SELECT json_group_array(o.name) FROM (
                 SELECT other.artist_id AS id, count(*) AS n
                 FROM (SELECT entity_id FROM artist_credit WHERE artist_id = a.id AND entity_type = 'recording' LIMIT 80) mine
                 JOIN artist_credit other ON other.entity_type = 'recording' AND other.entity_id = mine.entity_id AND other.artist_id <> a.id
                 GROUP BY other.artist_id ORDER BY n DESC LIMIT 12) top JOIN artist o ON o.id = top.id) AS collaborators,
              (SELECT json_group_array(name) FROM (
                 SELECT ge.name, count(*) AS n FROM artist_credit c JOIN genre_tag gt ON gt.entity_type = 'release_group' AND gt.entity_id = c.entity_id JOIN genre ge ON ge.id = gt.genre_id
                 WHERE c.artist_id = a.id AND c.entity_type = 'release_group' GROUP BY ge.id ORDER BY n DESC LIMIT 4)) AS genres
       FROM artist a WHERE a.id IN (SELECT value FROM json_each(?1))`,
      )
        .bind(JSON.stringify(missing))
        .all<Row>();
      return Object.fromEntries(results.map((r) => [text(r.id), r]));
    }),
  ]);

  const byId = (rows: D1Result | undefined) => new Map(((rows?.results ?? []) as Row[]).map((r) => [text(r.id), r]));
  const groupOf = (rows: D1Result | undefined, key: string) => {
    const m = new Map<string, Row[]>();
    for (const r of (rows?.results ?? []) as Row[]) m.set(text(r[key]), [...(m.get(text(r[key])) ?? []), r]);
    return m;
  };
  const groups = byId(groupRows);
  const editions = groupOf(editionRows, 'group_id');
  const tracks = groupOf(trackRows, 'group_id');
  const songs = byId(songRows);
  const songAlbums = groupOf(songAlbumRows, 'recording_id');
  const artists = new Map(Object.entries(artistFacts).filter((e): e is [string, Row] => e[1] !== null));
  const artistAlbums = groupOf(artistAlbumRows, 'artist_id');

  const side = (r: Row, href: string, art: string | null, artKind: Side['artKind']): Side => ({
    id: text(r.id),
    title: text(r.title),
    href,
    art,
    artKind: art ? artKind : null,
    source: SOURCES[text(r.source)] ?? text(r.source),
    mbid: (r.mbid as string | null) ?? null,
  });
  const links = (r: Row) => [r.mbid && 'MusicBrainz', r.spotify_id && 'Spotify', r.genius_url && 'Genius'].filter(Boolean).join(', ') || 'none';
  const count = (n: unknown, one: string) => (Number(n) > 0 ? plural(Number(n), one) : 'none');

  for (const pair of pairs) {
    const [idA, idB] = [pair.entity_a, pair.entity_b!];
    if (pair.entity_type === 'release_group') {
      const [ra, rb] = [groups.get(idA), groups.get(idB)];
      if (!ra || !rb) continue;
      const facts = (r: Row, id: string): AlbumFacts => ({
        title: text(r.title),
        type: TYPE_NAMES[text(r.type)] ?? (text(r.type) || null),
        artists: list(r.artists),
        date: (r.date as string | null) ?? null,
        barcodes: (editions.get(id) ?? []).map((e) => text(e.barcode)).filter(Boolean),
        tracks: (tracks.get(id) ?? []).map((t) => ({
          position: `${Number(t.disc) > 1 ? `${t.disc}.` : ''}${t.position}`,
          title: text(t.title),
          length_ms: (t.length_ms as number | null) ?? null,
          recording_id: text(t.recording_id),
          isrc: (t.isrc as string | null) ?? null,
        })),
      });
      const [fa, fb] = [facts(ra, idA), facts(rb, idB)];
      const aligned = alignTracks(fa.tracks, fb.tracks);
      const { verdict, sure, reasons } = albumVerdict(fa, fb, aligned);
      const total = (f: AlbumFacts) => formatDuration(f.tracks.reduce((s, t) => s + (t.length_ms ?? 0), 0) || null) ?? '';
      const eds = (id: string) =>
        (editions.get(id) ?? [])
          .map((e) => [text(e.title), [text(e.country), text(e.format), text(e.date).slice(0, 4), `${e.tracks} tracks`].filter(Boolean).join(' · ')].join(': '))
          .join('\n');
      const labels = (id: string) => [...new Set((editions.get(id) ?? []).map((e) => text(e.label)).filter(Boolean))].join(', ');
      out.set(pair.id, {
        verdict,
        sure,
        reasons,
        a: side(ra, `/album/${idA}`, (ra.art as string | null) ?? null, 'cover'),
        b: side(rb, `/album/${idB}`, (rb.art as string | null) ?? null, 'cover'),
        rows: [
          { label: 'By', a: fa.artists.join(', '), b: fb.artists.join(', ') },
          { label: 'Kind', a: fa.type ?? '', b: fb.type ?? '' },
          { label: 'Released', a: fa.date ?? '', b: fb.date ?? '' },
          { label: 'Tracks', a: String(fa.tracks.length), b: String(fb.tracks.length) },
          { label: 'Length', a: total(fa), b: total(fb) },
          { label: 'Label', a: labels(idA), b: labels(idB) },
          { label: 'Barcode', a: fa.barcodes.join(', '), b: fb.barcodes.join(', ') },
          { label: 'Editions', a: eds(idA), b: eds(idB) },
          { label: 'Rated', a: count(ra.ratings, 'time'), b: count(rb.ratings, 'time') },
          { label: 'Source', a: SOURCES[text(ra.source)] ?? text(ra.source), b: SOURCES[text(rb.source)] ?? text(rb.source) },
          { label: 'Linked to', a: links(ra), b: links(rb) },
        ],
        tracks: aligned,
      });
    } else if (pair.entity_type === 'recording') {
      const [ra, rb] = [songs.get(idA), songs.get(idB)];
      if (!ra || !rb) continue;
      const facts = (r: Row): SongFacts => ({
        title: text(r.title),
        artists: list(r.artists),
        length_ms: (r.length_ms as number | null) ?? null,
        isrc: (r.isrc as string | null) ?? null,
        work_id: (r.work_id as string | null) ?? null,
        genius_url: (r.genius_url as string | null) ?? null,
        is_live: (r.is_live as number | null) ?? null,
        writers: list(r.writers),
      });
      const { verdict, sure, reasons } = songVerdict(facts(ra), facts(rb), { versionPair: pair.kind === 'version_of_recording' });
      const albums = (id: string) => songAlbums.get(id) ?? [];
      const on = (id: string) =>
        albums(id)
          .map((g) => `${g.title}${g.type && g.type !== 'album' ? ` (${TYPE_NAMES[text(g.type)] ?? g.type})` : ''}${g.year ? `, ${g.year}` : ''}`)
          .join('\n');
      const flags = (r: Row) =>
        [r.is_live === 1 && 'Live', r.is_instrumental === 1 && 'Instrumental', r.explicit === 1 && 'Explicit', r.bpm && `${Math.round(Number(r.bpm))} BPM`].filter(Boolean).join(' · ');
      const cover = (id: string) => (albums(id).find((g) => g.art_key)?.art_key as string | undefined) ?? null;
      out.set(pair.id, {
        verdict,
        sure,
        reasons,
        a: { ...side(ra, `/track/${idA}`, cover(idA), 'cover'), artist: list(ra.artists)[0] ?? null, lengthMs: (ra.length_ms as number | null) ?? null },
        b: { ...side(rb, `/track/${idB}`, cover(idB), 'cover'), artist: list(rb.artists)[0] ?? null, lengthMs: (rb.length_ms as number | null) ?? null },
        rows: [
          { label: 'By', a: list(ra.artists).join(', '), b: list(rb.artists).join(', ') },
          { label: 'Featuring', a: list(ra.featured).join(', '), b: list(rb.featured).join(', ') },
          { label: 'Length', a: formatDuration(ra.length_ms as number | null) ?? '', b: formatDuration(rb.length_ms as number | null) ?? '' },
          { label: 'Released', a: text(ra.date), b: text(rb.date) },
          { label: 'On', a: on(idA), b: on(idB) },
          { label: 'Written by', a: list(ra.writers).join(', '), b: list(rb.writers).join(', ') },
          { label: 'Produced by', a: list(ra.producers).join(', '), b: list(rb.producers).join(', ') },
          { label: 'Work', a: text(ra.work), b: text(rb.work) },
          { label: 'ISRC', a: text(ra.isrc), b: text(rb.isrc) },
          { label: 'Sound', a: flags(ra), b: flags(rb) },
          { label: 'Rated', a: count(ra.ratings, 'time'), b: count(rb.ratings, 'time') },
          { label: 'Played', a: count(ra.plays, 'time'), b: count(rb.plays, 'time') },
          { label: 'Your file', a: Number(ra.files) > 0 ? 'yes' : '', b: Number(rb.files) > 0 ? 'yes' : '' },
          { label: 'Source', a: SOURCES[text(ra.source)] ?? text(ra.source), b: SOURCES[text(rb.source)] ?? text(rb.source) },
          { label: 'Linked to', a: links(ra), b: links(rb) },
        ],
      });
    } else if (pair.entity_type === 'artist') {
      const [ra, rb] = [artists.get(idA), artists.get(idB)];
      if (!ra || !rb) continue;
      const facts = (r: Row): ArtistFacts => ({
        mbid: (r.mbid as string | null) ?? null,
        disambiguation: (r.disambiguation as string | null) || null,
        area: (r.area as string | null) || null,
        begin: (r.begin as string | null) || null,
        collaborators: list(r.collaborators),
        genres: list(r.genres),
      });
      const { verdict, sure, reasons } = artistVerdict(facts(ra), facts(rb));
      const albumsOf = (id: string) => {
        const all = artistAlbums.get(id) ?? [];
        const shown = all.slice(-6).map((g) => `${g.title}${g.year ? ` (${g.year})` : ''}`);
        return `${shown.join('\n')}${all.length > 6 ? `\nand ${all.length - 6} more` : ''}`;
      };
      const roles = (r: Row) =>
        list(r.roles)
          .map((x) => {
            const [role, n] = x.split(':');
            return `${(role ?? '').replace(/_/g, ' ')} ${n}`;
          })
          .join(', ');
      out.set(pair.id, {
        verdict,
        sure,
        reasons,
        a: side(ra, `/artist/${idA}`, (ra.art as string | null) ?? null, 'picture'),
        b: side(rb, `/artist/${idB}`, (rb.art as string | null) ?? null, 'picture'),
        rows: [
          { label: 'Known as', a: text(ra.disambiguation), b: text(rb.disambiguation) },
          { label: 'From', a: text(ra.area), b: text(rb.area) },
          { label: 'Since', a: text(ra.begin), b: text(rb.begin) },
          { label: 'Albums', a: albumsOf(idA), b: albumsOf(idB) },
          { label: 'Songs', a: count(ra.songs, 'song'), b: count(rb.songs, 'song') },
          { label: 'Credited for', a: roles(ra), b: roles(rb) },
          { label: 'Works with', a: list(ra.collaborators).slice(0, 5).join(', '), b: list(rb.collaborators).slice(0, 5).join(', ') },
          { label: 'Genres', a: list(ra.genres).join(', '), b: list(rb.genres).join(', ') },
          { label: 'Source', a: SOURCES[text(ra.source)] ?? text(ra.source), b: SOURCES[text(rb.source)] ?? text(rb.source) },
          { label: 'Linked to', a: links(ra), b: links(rb) },
        ],
      });
    }
  }
  return out;
}
