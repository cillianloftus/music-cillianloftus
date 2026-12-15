import { env } from 'cloudflare:workers';
import { splitVersion } from './versions';

interface Release {
  id: string;
  type: string;
  title: string;
  quality_score?: number | null;
}

/** A remix or version single or EP ("Holiday (A7S Remix)"): its score is its song's, borrowed. */
export const isVersionRelease = (a: { type: string; title: string }) => (a.type === 'single' || a.type === 'ep') && splitVersion(a.title).version !== null;

/**
 * The releases an artist's average is taken over: each rated one that says
 * something of its own. Left out (KSI read 61 off 20 releases, 15 Dec, his
 * albums 42 to 53):
 *  - remix and version releases, which only borrow their song's score
 *    (Don't Play's 67 counted five times);
 *  - singles and EPs whose songs are all on the standard edition of a rated
 *    album, mixtape or EP of theirs: the same songs counted again (a single
 *    is rated because its song was). Only the standard edition, as the album's
 *    score is taken from it: a single whose song is on a deluxe alone keeps
 *    its place.
 */
export async function countedReleases<T extends Release>(albums: T[]): Promise<T[]> {
  const rated = albums.filter((a) => a.quality_score != null && !isVersionRelease(a));
  const longer = rated.filter((a) => a.type !== 'single');
  const short = rated.filter((a) => a.type === 'single' || a.type === 'ep');
  if (longer.length === 0 || short.length === 0) return rated;
  // Each longer release's standard edition, one by one (the view built for an IN would read it whole).
  const standards = (
    await env.DB.batch(
      longer.map((a) => env.DB.prepare(`SELECT release_id FROM v_release_group_canonical WHERE release_group_id = ?`).bind(a.id)),
    )
  ).flatMap((r) => (r.results as { release_id: string }[]).map((x) => x.release_id));
  // Each short release with every song (on any of its editions) on one of those standard editions.
  const { results } = await env.DB.prepare(
    `SELECT s.value AS id FROM json_each(?1) s
     WHERE EXISTS (SELECT 1 FROM release x JOIN track t ON t.release_id = x.id WHERE x.release_group_id = s.value)
       AND NOT EXISTS (
         SELECT 1 FROM release x JOIN track t ON t.release_id = x.id
         WHERE x.release_group_id = s.value
           AND NOT EXISTS (
             SELECT 1 FROM track t2
             WHERE t2.recording_id = t.recording_id
               AND t2.release_id IN (SELECT value FROM json_each(?2))
               AND t2.release_id NOT IN (SELECT id FROM release WHERE release_group_id = s.value)))`,
  )
    .bind(JSON.stringify(short.map((a) => a.id)), JSON.stringify(standards))
    .all<{ id: string }>();
  const repeated = new Set(results.map((r) => r.id));
  return rated.filter((a) => !repeated.has(a.id));
}
