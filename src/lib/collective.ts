/**
 * A group's songs found through its members (11 Dec, Cillian: Glory Sound
 * Prep, a collective of Jon Bellion, Mark Williams and Raul Cubina that is
 * credited on nothing). A song counts when every member has some credit on
 * it (artist, writer, producer, player: any role) and it came out while the
 * group was active, by its begin and end dates on the artist (no end: to
 * now), so changing those dates changes the list. Songs credited to the
 * group itself are on its page already and are left out here.
 */

import { env } from 'cloudflare:workers';

/**
 * What decides a group's collective songs: its members and its years. Part
 * of the cache key for its favourite tracks (catalogue.ts artistTracks), so
 * a change of dates or members is seen at once. Empty when it has fewer
 * than two members (not a collective).
 */
export async function collectiveKey(groupId: string): Promise<string> {
  const row = await env.DB.prepare(
    `SELECT a.begin_date, a.end_date,
            (SELECT group_concat(artist_id) FROM (SELECT artist_id FROM artist_link WHERE other_id = a.id AND kind = 'member_of' ORDER BY artist_id)) AS members,
            (SELECT count(*) FROM artist_link WHERE other_id = a.id AND kind = 'member_of') AS n
     FROM artist a WHERE a.id = ?`,
  )
    .bind(groupId)
    .first<{ begin_date: string | null; end_date: string | null; members: string | null; n: number }>();
  if (!row || row.n < 2) return '';
  return `${row.begin_date ?? ''}-${row.end_date ?? ''}-${row.members}`;
}

/** The songs every member is credited on in the group's years, oldest first (not those credited to the group itself). */
export async function collectiveSongIds(groupId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `WITH members AS (
       SELECT artist_id FROM artist_link WHERE other_id = ?1 AND kind = 'member_of'
     ),
     span AS (
       SELECT CAST(substr(begin_date, 1, 4) AS INTEGER) AS from_year,
              coalesce(CAST(substr(end_date, 1, 4) AS INTEGER), 9999) AS to_year
       FROM artist WHERE id = ?1
     ),
     everyone AS (
       SELECT c.entity_id AS id FROM artist_credit c
       WHERE c.entity_type = 'recording' AND c.artist_id IN (SELECT artist_id FROM members)
       GROUP BY c.entity_id
       HAVING count(DISTINCT c.artist_id) = (SELECT count(*) FROM members)
     ),
     dated AS (
       SELECT r.id, r.title,
              coalesce(r.first_release_date,
                       (SELECT min(x.date) FROM track t JOIN release x ON x.id = t.release_id WHERE t.recording_id = r.id)) AS released
       FROM everyone e JOIN recording r ON r.id = e.id
       -- Songs under the group's own name are its own; a credit in some
       -- other role (GSP producing Fall in Line) leaves them together songs.
       WHERE NOT EXISTS (SELECT 1 FROM artist_credit g WHERE g.entity_type = 'recording' AND g.entity_id = r.id AND g.artist_id = ?1 AND g.role = 'primary')
     )
     SELECT d.id FROM dated d, span s
     WHERE (SELECT count(*) FROM members) >= 2
       AND d.released IS NOT NULL
       AND CAST(substr(d.released, 1, 4) AS INTEGER) BETWEEN coalesce(s.from_year, 0) AND s.to_year
     ORDER BY d.released, d.title
     LIMIT 1000`,
  )
    .bind(groupId)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

const WORDS = ['', 'one', 'both', 'three', 'four', 'five', 'six', 'seven', 'eight'];

/** "Songs by all three", for the section of a collective's songs beside its own. */
export function togetherHeading(members: number): string {
  if (members === 2) return 'Songs by both';
  return `Songs by all ${WORDS[members] ?? members}`;
}
