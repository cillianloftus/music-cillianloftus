/**
 * The pages a write must show on at once (page-cache.ts verdict): the page
 * it was made on, and the pages of every song, album, artist and playlist
 * it names, with each song's albums and artists. Read from the request
 * alone, so no write endpoint has to say: its address, its body (ids are
 * UUIDs wherever they appear) and the page that sent it.
 *
 * Some writes move far more than what they name: weights and track kinds
 * move every score, a merge or the genre tree moves pages all over. Those
 * mark every page. Anything else that moves elsewhere (an album's score on
 * a genre page after a rating) is refreshed behind the next visit there.
 */

import { env } from 'cloudflare:workers';
import { isCacheablePage } from './page-cache';

/** Writes whose effect reaches every page. */
const EVERYWHERE = [
  '/api/write/weights',
  '/api/write/track-kind',
  '/api/write/review',
  '/api/write/genre',
  '/api/write/unofficial',
  '/api/write/revert',
  '/api/write/roles',
  '/api/write/artist-names',
  '/api/write/refresh-all',
];

/** Writes that change what home shows (recently rated, the board, picks). */
const HOME = ['/api/write/rating', '/api/quick', '/api/write/queue'];

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** A body read for ids only when small: an upload is left alone. */
const BODY_MAX = 64 * 1024;

/** The body of a write, as text, when it is small enough to look through; read from a copy, before the write consumes it. */
export function bodyText(request: Request): Promise<string> {
  const length = Number(request.headers.get('content-length') ?? NaN);
  if (!Number.isFinite(length) || length > BODY_MAX) return Promise.resolve('');
  return request
    .clone()
    .text()
    .catch(() => '');
}

const startsWithAny = (path: string, list: string[]) => list.some((p) => path === p || path.startsWith(`${p}/`));

export async function pagesTouched(url: URL, body: string, referer: string | null): Promise<string[]> {
  if (startsWithAny(url.pathname, EVERYWHERE)) return ['*'];
  const pages = new Set<string>();
  if (startsWithAny(url.pathname, HOME)) {
    pages.add('/');
    pages.add('/home');
  }
  let from: URL | null = null;
  try {
    from = referer ? new URL(referer) : null;
  } catch {
    from = null;
  }
  if (from && from.origin === url.origin && isCacheablePage(from.pathname)) pages.add(from.pathname);

  const ids = [...new Set([url.pathname + url.search, from?.pathname ?? '', body].join(' ').match(UUID) ?? [])].map((id) => id.toLowerCase()).slice(0, 200);
  if (ids.length) {
    const { results } = await env.DB.prepare(
      `WITH ids(id) AS (SELECT value FROM json_each(?1))
       SELECT '/track/' || r.id AS p FROM recording r JOIN ids ON ids.id = r.id
       UNION SELECT '/album/' || x.release_group_id FROM track t JOIN release x ON x.id = t.release_id JOIN ids ON ids.id = t.recording_id
       UNION SELECT '/album/' || g.id FROM release_group g JOIN ids ON ids.id = g.id
       UNION SELECT '/album/' || x.release_group_id FROM release x JOIN ids ON ids.id = x.id
       UNION SELECT '/artist/' || c.artist_id FROM artist_credit c JOIN ids ON ids.id = c.entity_id
             WHERE c.entity_type IN ('recording', 'release_group') AND c.role IN ('primary', 'featured')
       UNION SELECT '/artist/' || a.id FROM artist a JOIN ids ON ids.id = a.id
       UNION SELECT '/playlist/' || d.id FROM definition d JOIN ids ON ids.id = d.id`,
    )
      .bind(JSON.stringify(ids))
      .all<{ p: string }>();
    for (const r of results) pages.add(r.p);
  }
  return [...pages];
}
