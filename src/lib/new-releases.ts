/**
 * New music from artists in the library (migration 0087). Each night the
 * artists that matter most here are looked at on Spotify a few dozen at a
 * time, round and round; any release of theirs from the last few months
 * the library does not hold is kept in new_release, and offered on the home
 * and Import pages to import in one tap, or all at once. Spotify, not
 * MusicBrainz: Spotify lists an album the day it is out, MusicBrainz can
 * take weeks.
 */

import { env } from 'cloudflare:workers';
import { ownerId } from './auth/user';
import { libraryFacts } from './discover';
import { queueSpotifyAlbums, spotifyKind, type Kind } from './import/discography';
import { createBatch, deleteBatch, PRIORITY } from './jobs/queue';
import type { Getter } from './spotify/album';
import { MARKET, spotifyFor } from './spotify/client';
import { splitVersion } from './versions';

/**
 * How far back a release counts as new the first time an artist is looked
 * at. After that each look reaches back to the one before (and a fortnight
 * more), however long ago it was: looks missed for months (Spotify signed
 * out, say) leave nothing out, and what is found stays offered until it is
 * imported or turned down, however long that takes.
 */
export const NEW_WITHIN_DAYS = 90;
/** Overlap with the previous look, for releases Spotify lists a little late. */
const OVERLAP_DAYS = 14;
/** The artists looked at: those with the most songs rated here. */
const WATCHED = 250;

export interface NewRelease {
  spotify_id: string;
  artist_id: string;
  artist: string;
  title: string;
  kind: Kind;
  release_date: string;
  total_tracks: number;
  art_url: string | null;
}

interface SpotifyAlbum {
  id: string;
  name: string;
  album_type: 'album' | 'single' | 'compilation';
  total_tracks: number;
  release_date: string;
  release_date_precision?: 'year' | 'month' | 'day';
  images?: { url: string; width: number | null }[];
}

/** A title to compare by: lower case, without an edition's parentheses or punctuation. */
export function titleToMatch(title: string): string {
  return title
    .toLowerCase()
    .replace(/\s*[([].*?[)\]]\s*/g, ' ')
    .replace(/\s+-\s+(deluxe|expanded|remaster(ed)?|anniversary).*$/i, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** The artists worth watching, most rated first: their Spotify ids. */
async function watched(): Promise<{ id: string; spotify_id: string; checked_at: string | null }[]> {
  const owner = await ownerId();
  if (!owner) return [];
  const counts = new Map<string, number>();
  for (const f of await libraryFacts(owner))
    for (const c of f.credits) if (c.role === 'primary') counts.set(c.id, (counts.get(c.id) ?? 0) + 1);
  const top = [...counts.entries()]
    .filter(([, n]) => n >= 3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, WATCHED)
    .map(([id]) => id);
  if (!top.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.spotify_id, k.checked_at FROM artist a LEFT JOIN artist_release_check k ON k.artist_id = a.id
     WHERE a.id IN (SELECT value FROM json_each(?1)) AND a.spotify_id IS NOT NULL
     ORDER BY k.checked_at IS NOT NULL, k.checked_at`,
  )
    .bind(JSON.stringify(top))
    .all<{ id: string; spotify_id: string; checked_at: string | null }>();
  return results;
}

/** What an artist already has here, to tell a new release from one held: Spotify ids and titles. */
async function heldBy(artistId: string): Promise<{ spotify: Set<string>; titles: Set<string> }> {
  const { results } = await env.DB.prepare(
    `SELECT g.title, g.spotify_id, (SELECT json_group_array(x.spotify_id) FROM release x WHERE x.release_group_id = g.id AND x.spotify_id IS NOT NULL) AS editions
     FROM artist_credit c JOIN release_group g ON g.id = c.entity_id
     WHERE c.artist_id = ? AND c.entity_type = 'release_group' AND c.role = 'primary'`,
  )
    .bind(artistId)
    .all<{ title: string; spotify_id: string | null; editions: string }>();
  const spotify = new Set<string>();
  const titles = new Set<string>();
  for (const r of results) {
    if (r.spotify_id) spotify.add(r.spotify_id);
    for (const id of JSON.parse(r.editions) as string[]) spotify.add(id);
    titles.add(titleToMatch(r.title));
  }
  return { spotify, titles };
}

/** The earliest release date that still counts as new for an artist last looked at then (or never). */
export function sinceFor(checkedAt: string | null, today: string): string {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const first = day(Date.parse(`${today}T00:00:00Z`) - NEW_WITHIN_DAYS * 86_400_000);
  if (!checkedAt) return first;
  const fromLast = day(Date.parse(checkedAt) - OVERLAP_DAYS * 86_400_000);
  return fromLast < first ? fromLast : first;
}

/** Of an artist's albums on Spotify, the new ones the library lacks: released since `since`. Pure. */
export function newOnes(albums: SpotifyAlbum[], held: { spotify: Set<string>; titles: Set<string> }, today: string, since = sinceFor(null, today)): SpotifyAlbum[] {
  const seen = new Set<string>();
  return albums.filter((a) => {
    if (a.release_date.length !== 10 || a.release_date < since || a.release_date > today) return false;
    if (held.spotify.has(a.id) || held.titles.has(titleToMatch(a.name))) return false;
    // A remix single is a version of a song, not new music to bring in.
    if (a.album_type === 'single' && splitVersion(a.name).version !== null) return false;
    const key = titleToMatch(a.name);
    if (seen.has(key)) return false; // the clean and explicit both listed
    seen.add(key);
    return true;
  });
}

/**
 * An artist's albums and singles back to `since`: newest first within each
 * group, page after page until a page reaches back past it (a pile-up of
 * months is read whole), at most ten pages a group.
 */
async function recentAlbums(spotify: Getter, artistSpotifyId: string, since: string): Promise<SpotifyAlbum[]> {
  const group = async (kind: 'album' | 'single') => {
    const out: SpotifyAlbum[] = [];
    for (let page = 0; page < 10; page++) {
      const { items, next } = await spotify.get<{ items: SpotifyAlbum[]; next?: string | null }>(
        `/artists/${artistSpotifyId}/albums?include_groups=${kind}&market=${MARKET}&limit=10&offset=${page * 10}`,
      );
      out.push(...items);
      if (!next || items.length < 10 || items.some((a) => a.release_date < since)) break;
    }
    return out;
  };
  const [albums, singles] = await Promise.all([group('album'), group('single')]);
  return [...albums, ...singles];
}

/**
 * One round of the look: artists not looked at for longest first, for as
 * long as the budget allows. Answers how many were looked at and found.
 */
export async function lookForNewReleases({ budgetMs = 50_000, limit = 60, client }: { budgetMs?: number; limit?: number; client?: Getter } = {}): Promise<{ looked: number; found: number; left: number }> {
  const owner = await ownerId();
  if (!owner) return { looked: 0, found: 0, left: 0 };
  const spotify = client ?? spotifyFor(owner);
  const artists = await watched();
  const deadline = Date.now() + budgetMs;
  const today = new Date().toISOString().slice(0, 10);
  let looked = 0;
  let found = 0;
  for (const artist of artists.slice(0, limit)) {
    if (Date.now() > deadline) break;
    let albums: SpotifyAlbum[];
    try {
      albums = await recentAlbums(spotify, artist.spotify_id, sinceFor(artist.checked_at, today));
    } catch (error) {
      // Spotify asking to wait, or signed out: stop for tonight rather than burn the rest.
      console.warn('New releases: Spotify refused', artist.id, error);
      break;
    }
    // Already offered (or turned down) is not news.
    const known = new Set(
      (await env.DB.prepare(`SELECT spotify_id FROM new_release WHERE artist_id = ?`).bind(artist.id).all<{ spotify_id: string }>()).results.map((r) => r.spotify_id),
    );
    const fresh = newOnes(albums, await heldBy(artist.id), today, sinceFor(artist.checked_at, today)).filter((a) => !known.has(a.id));
    const statements = fresh.map((a) =>
      env.DB.prepare(
        `INSERT INTO new_release (spotify_id, artist_id, title, kind, release_date, total_tracks, art_url)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (spotify_id) DO NOTHING`,
      ).bind(a.id, artist.id, a.name, spotifyKind(a), a.release_date, a.total_tracks, pickArt(a.images)),
    );
    statements.push(
      env.DB.prepare(
        `INSERT INTO artist_release_check (artist_id, checked_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT (artist_id) DO UPDATE SET checked_at = excluded.checked_at`,
      ).bind(artist.id),
    );
    await env.DB.batch(statements);
    looked += 1;
    found += fresh.length;
  }
  return { looked, found, left: Math.max(0, artists.length - looked) };
}

/** The cover nearest 300px wide. */
function pickArt(images: SpotifyAlbum['images']): string | null {
  if (!images?.length) return null;
  return [...images].sort((a, b) => Math.abs((a.width ?? 300) - 300) - Math.abs((b.width ?? 300) - 300))[0]!.url;
}

/**
 * New releases waiting for a decision, newest first. One the library has
 * since got (imported another way, or by its Spotify link) is marked done
 * and left out.
 */
export async function waitingReleases(): Promise<NewRelease[]> {
  const { results } = await env.DB.prepare(
    `SELECT n.spotify_id, n.artist_id, a.name AS artist, n.title, n.kind, n.release_date, n.total_tracks, n.art_url,
            EXISTS (SELECT 1 FROM release_group g WHERE g.spotify_id = n.spotify_id)
              OR EXISTS (SELECT 1 FROM release x WHERE x.spotify_id = n.spotify_id) AS held
     FROM new_release n JOIN artist a ON a.id = n.artist_id
     WHERE n.imported_at IS NULL AND n.dismissed_at IS NULL
     ORDER BY n.release_date DESC, n.found_at DESC`,
  ).all<NewRelease & { held: number }>();
  const held = results.filter((r) => r.held).map((r) => r.spotify_id);
  if (held.length)
    await env.DB.prepare(`UPDATE new_release SET imported_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE spotify_id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(held))
      .run();
  return results.filter((r) => !r.held).map(({ held: _held, ...r }) => r);
}

/** Queues new releases for import (all waiting, when no ids are given), as one batch. */
export async function importNewReleases(ids?: string[]): Promise<{ queued: number }> {
  const waiting = await waitingReleases();
  const chosen = ids ? waiting.filter((w) => ids.includes(w.spotify_id)) : waiting;
  if (!chosen.length) return { queued: 0 };
  const batch = await createBatch(chosen.length === 1 ? `${chosen[0]!.artist}: ${chosen[0]!.title}` : 'New releases', 'other', null);
  const result = await queueSpotifyAlbums(
    chosen.map((c) => ({ id: c.spotify_id, name: `${c.artist}: ${c.title}` })),
    PRIORITY.asked,
    batch,
  );
  if (!result.queued.length) await deleteBatch(batch);
  await env.DB.prepare(`UPDATE new_release SET imported_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE spotify_id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(chosen.map((c) => c.spotify_id)))
    .run();
  return { queued: result.queued.length };
}

/** Turns a new release down: not offered again. */
export async function dismissNewRelease(spotifyId: string): Promise<void> {
  await env.DB.prepare(`UPDATE new_release SET dismissed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE spotify_id = ?`).bind(spotifyId).run();
}
