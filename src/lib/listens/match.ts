/**
 * Which catalogue recording a listened track is, if any. One matcher for
 * every source: by Spotify id, then MusicBrainz recording id, then artist
 * (any credited name, "A feat. B" split) and title, preferring the
 * recording on the album the source named. A title alone never matches.
 */

import { env } from 'cloudflare:workers';
import { byDayMap } from '../library-cache';
import { normaliseName, normaliseTitle } from '../text';
import { titleKey, type TrackNaming } from './keys';

interface IndexRow {
  id: string;
  title: string;
  mbid: string | null;
  spotify_id: string | null;
  length_ms: number | null;
  artists: string | null;
  albums: string | null;
}

export interface CatalogueIndex {
  bySpotify: Map<string, IndexRow>;
  byMbid: Map<string, IndexRow>;
  byName: Map<string, IndexRow[]>;
}

/** Splits "A feat. B", "A & B", "A, B" into the names a credit might use. */
export function artistNames(credit: string): string[] {
  const whole = normaliseName(credit);
  const parts = credit
    .split(/\s+(?:feat\.?|ft\.?|featuring|with|x|&|and|vs\.?)\s+|,\s*|\s*;\s*/i)
    .map((p) => normaliseName(p))
    .filter(Boolean);
  return [...new Set([whole, ...parts])];
}

export function indexOf(rows: IndexRow[]): CatalogueIndex {
  const bySpotify = new Map<string, IndexRow>();
  const byMbid = new Map<string, IndexRow>();
  const byName = new Map<string, IndexRow[]>();
  for (const row of rows) {
    if (row.spotify_id) bySpotify.set(row.spotify_id, row);
    if (row.mbid) byMbid.set(row.mbid, row);
    // As titled, and without "feat. X" (one source names the guest, another not).
    const titles = new Set([normaliseTitle(row.title), titleKey(row.title)]);
    for (const artist of JSON.parse(row.artists ?? '[]') as string[]) {
      for (const title of titles) {
        const key = `${normaliseName(artist)}\u0000${title}`;
        const list = byName.get(key);
        if (!list) byName.set(key, [row]);
        else if (!list.includes(row)) list.push(row);
      }
    }
  }
  return { bySpotify, byMbid, byName };
}

/** A recording's names as credited and its albums' titles: what matching by name needs beyond the recording row. */
type Names = Pick<IndexRow, 'artists' | 'albums'>;

/** Ids a statement is given at a time: bound JSON stays well under D1's limits. */
const CHUNK = 2000;

async function namesOf(ids: string[]): Promise<Record<string, Names>> {
  const statements = [];
  for (let i = 0; i < ids.length; i += CHUNK)
    statements.push(
      env.DB.prepare(
        `SELECT r.value AS id,
                (SELECT json_group_array(coalesce(c.credited_as, a.name)) FROM artist_credit c JOIN artist a ON a.id = c.artist_id
                 WHERE c.entity_type = 'recording' AND c.entity_id = r.value AND c.role IN ('primary', 'featured')) AS artists,
                (SELECT json_group_array(g.title) FROM track t JOIN release x ON x.id = t.release_id
                 JOIN release_group g ON g.id = x.release_group_id WHERE t.recording_id = r.value) AS albums
         FROM json_each(?1) r`,
      ).bind(JSON.stringify(ids.slice(i, i + CHUNK))),
    );
  const out: Record<string, Names> = {};
  for (const { results } of await env.DB.batch<Names & { id: string }>(statements)) for (const { id, ...names } of results) out[id] = names;
  return out;
}

/**
 * Every recording, keyed every way a listen might name it. The recordings
 * themselves are read fresh (their Spotify and MusicBrainz ids fill in
 * place); their credited names and album titles are kept for the day and
 * grown as recordings are imported (byDayMap). Read whole each time, this
 * was a million rows a run, six runs a day: 40% of the day's reads (29 Nov).
 */
export async function catalogueIndex(): Promise<CatalogueIndex> {
  const { results } = await env.DB.prepare(`SELECT id, title, mbid, spotify_id, length_ms FROM recording`).all<Omit<IndexRow, 'artists' | 'albums'>>();
  const names: Record<string, Names | null> = { ...(await byDayMap('match-names:v1', results.map((r) => r.id), namesOf)) };
  // Every recording has a credited artist (none without on 29 Nov), so one kept without was
  // caught mid-import: read again, not left unmatchable by name until tomorrow.
  const caught = results.filter((r) => !names[r.id] || names[r.id]!.artists === '[]').map((r) => r.id);
  if (caught.length) Object.assign(names, await namesOf(caught));
  return indexOf(results.map((r) => ({ ...r, artists: names[r.id]?.artists ?? null, albums: names[r.id]?.albums ?? null })));
}

/**
 * A title without the film or show it comes from, as Spotify names
 * soundtrack songs: 'Lose Yourself - From "8 Mile" Soundtrack', 'Sincerely
 * Me - From The “Dear Evan Hansen” Original Motion Picture Soundtrack',
 * '30/90 (from "tick, tick... BOOM!" Soundtrack…)'. For matching only: the
 * listen's own key keeps the title as heard.
 */
export function withoutSource(title: string): string {
  return title
    .replace(/\s+[-–—]\s+from\s.+$/i, '')
    .replace(/\s*[([](?:from|taken from)\s[^)\]]*[)\]]/gi, '')
    .trim();
}

export function matchTrack(index: CatalogueIndex, t: TrackNaming): IndexRow | null {
  if (t.spotify_id) {
    const exact = index.bySpotify.get(t.spotify_id);
    if (exact) return exact;
  }
  if (t.mbid) {
    const exact = index.byMbid.get(t.mbid);
    if (exact) return exact;
  }
  const titles = [...new Set([normaliseTitle(t.title), titleKey(t.title), titleKey(withoutSource(t.title))])];
  const album = t.album ? normaliseTitle(t.album) : null;
  for (const title of titles) {
    for (const artist of artistNames(t.artist)) {
      const candidates = index.byName.get(`${artist}\u0000${title}`);
      if (!candidates?.length) continue;
      const onAlbum = album ? candidates.find((c) => (JSON.parse(c.albums ?? '[]') as string[]).some((a) => normaliseTitle(a) === album)) : undefined;
      return onAlbum ?? candidates[0]!;
    }
  }
  return null;
}
