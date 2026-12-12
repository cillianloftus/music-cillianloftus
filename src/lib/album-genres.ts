/**
 * Every album's genres, worked out in code from the raw tags. The view
 * v_release_group_genre picks, for each album, the tags that win (set by
 * hand first, then the heaviest of each genre); asked for whole it built
 * about 460,000 rows to give 33,000. The raw tags are about 38,000 rows,
 * and the same rule (albumGenreWeights, tested against the view) is applied
 * here. For readings over the whole library only: one album still reads the
 * view.
 */

import { env } from 'cloudflare:workers';
import { perRequest } from './request-scope';

export interface AlbumTag {
  /** The album (release group). */
  a: string;
  g: string;
  source: string;
  w: number | null;
}

/** Every album tag, once per request however many readings ask. */
export function albumTagRows(): Promise<AlbumTag[]> {
  return perRequest('album-tag-rows', async () => {
    const { results } = await env.DB.prepare(
      `SELECT entity_id AS a, genre_id AS g, source, weight AS w FROM genre_tag WHERE entity_type = 'release_group'`,
    ).all<AlbumTag>();
    return results;
  });
}

/** Each album's main artists, once per request. */
export function albumArtistRows(): Promise<{ a: string; artist: string }[]> {
  return perRequest('album-artist-rows', async () => {
    const { results } = await env.DB.prepare(
      `SELECT entity_id AS a, artist_id AS artist FROM artist_credit WHERE entity_type = 'release_group' AND +role = 'primary'`,
    ).all<{ a: string; artist: string }>();
    return results;
  });
}

/**
 * The view's rule: a tag counts if it was set by hand or the album has none
 * set by hand, and no other source gives the same genre more weight (on a
 * tie, the source first in order wins). Pure.
 */
export function albumGenreWeights(tags: AlbumTag[]): Record<string, Record<string, number>> {
  const byAlbum = new Map<string, AlbumTag[]>();
  for (const t of tags) {
    const list = byAlbum.get(t.a);
    if (list) list.push(t);
    else byAlbum.set(t.a, [t]);
  }
  const out: Record<string, Record<string, number>> = {};
  for (const [album, list] of byAlbum) {
    const handSet = list.some((t) => t.source === 'manual');
    for (const t of list) {
      if (handSet && t.source !== 'manual') continue;
      const beaten = list.some(
        (b) =>
          b.g === t.g &&
          b.source !== t.source &&
          b.w !== null &&
          t.w !== null &&
          (b.w > t.w || (b.w === t.w && b.source < t.source)),
      );
      if (beaten) continue;
      (out[album] ??= {})[t.g] = t.w as number;
    }
  }
  return out;
}

/**
 * How many tags each artist's albums carry for each genre (every source
 * counted, as before), from the raw rows. Pure.
 */
export function artistGenreCounts(tags: AlbumTag[], artists: { a: string; artist: string }[]): Record<string, Record<string, number>> {
  const perAlbum = new Map<string, Map<string, number>>();
  for (const t of tags) {
    const m = perAlbum.get(t.a) ?? new Map<string, number>();
    m.set(t.g, (m.get(t.g) ?? 0) + 1);
    perAlbum.set(t.a, m);
  }
  const out: Record<string, Record<string, number>> = {};
  for (const { a, artist } of artists) {
    const genres = perAlbum.get(a);
    if (!genres) continue;
    const v = (out[artist] ??= {});
    for (const [g, n] of genres) v[g] = (v[g] ?? 0) + n;
  }
  return out;
}
