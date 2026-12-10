/**
 * Artists set apart (migration 0085): a friend whose music is kept and
 * played but never scored against anyone. What is theirs (songs and albums
 * they are a primary artist on) is never offered for rating and never
 * listed beside others; their own pages still open, without rating
 * controls, and their plays still count.
 *
 * Read once a request: a handful of rows by index (the set apart are few).
 */

import { env } from 'cloudflare:workers';
import { perRequest } from './request-scope';

export interface Apart {
  artists: Set<string>;
  albums: Set<string>;
  recordings: Set<string>;
}

const NONE: Apart = { artists: new Set(), albums: new Set(), recordings: new Set() };

export function apart(): Promise<Apart> {
  return perRequest('apart', async () => {
    const { results: artists } = await env.DB.prepare(`SELECT artist_id AS id FROM artist_apart`).all<{ id: string }>();
    if (artists.length === 0) return NONE;
    const { results } = await env.DB.prepare(
      `SELECT entity_type AS type, entity_id AS id FROM artist_credit
       WHERE artist_id IN (SELECT artist_id FROM artist_apart) AND role = 'primary' AND entity_type IN ('recording', 'release_group')`,
    ).all<{ type: 'recording' | 'release_group'; id: string }>();
    return {
      artists: new Set(artists.map((a) => a.id)),
      albums: new Set(results.filter((r) => r.type === 'release_group').map((r) => r.id)),
      recordings: new Set(results.filter((r) => r.type === 'recording').map((r) => r.id)),
    };
  });
}

/** Whether a song, album or artist is set apart. */
export async function isApart(type: 'recording' | 'release_group' | 'artist', id: string): Promise<boolean> {
  const a = await apart();
  return (type === 'artist' ? a.artists : type === 'release_group' ? a.albums : a.recordings).has(id);
}

/** A list without what is set apart, by each item's id for its kind. */
export async function withoutApart<T>(items: T[], kind: 'recording' | 'release_group' | 'artist', idOf: (item: T) => string | null | undefined): Promise<T[]> {
  const a = await apart();
  const set = kind === 'artist' ? a.artists : kind === 'release_group' ? a.albums : a.recordings;
  if (set.size === 0) return items;
  return items.filter((item) => {
    const id = idOf(item);
    return !id || !set.has(id);
  });
}

/** Sets an artist apart, or brings them back. */
export async function setApart(artistId: string, on: boolean): Promise<void> {
  await env.DB.prepare(on ? `INSERT INTO artist_apart (artist_id) VALUES (?) ON CONFLICT DO NOTHING` : `DELETE FROM artist_apart WHERE artist_id = ?`)
    .bind(artistId)
    .run();
}
