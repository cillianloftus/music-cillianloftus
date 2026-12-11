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
import { trackPlaces, type FeaturedTrack } from './catalogue';

export async function collectiveSongs(groupId: string, viewerId: string | null): Promise<FeaturedTrack[]> {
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
       WHERE NOT EXISTS (SELECT 1 FROM artist_credit g WHERE g.entity_type = 'recording' AND g.entity_id = r.id AND g.artist_id = ?1)
     )
     SELECT d.id, d.title, d.released,
            (SELECT group_concat(a.name, ', ') FROM artist_credit p JOIN artist a ON a.id = p.artist_id
             WHERE p.entity_type = 'recording' AND p.entity_id = d.id AND p.role = 'primary') AS lead
     FROM dated d, span s
     WHERE (SELECT count(*) FROM members) >= 2
       AND d.released IS NOT NULL
       AND CAST(substr(d.released, 1, 4) AS INTEGER) BETWEEN coalesce(s.from_year, 0) AND s.to_year
     LIMIT 500`,
  )
    .bind(groupId)
    .all<{ id: string; title: string; released: string | null; lead: string | null }>();
  if (results.length === 0) return [];
  const [places, scores] = await Promise.all([
    trackPlaces(results.map((r) => r.id)),
    viewerId
      ? // Read whole and matched here: the view is built whole for any IN on it (as artistFeatures).
        env.DB.prepare(`SELECT recording_id, quality_score, personal_score FROM v_recording_score WHERE user_id = ?`)
          .bind(viewerId)
          .all<{ recording_id: string; quality_score: number | null; personal_score: number | null }>()
          .then((r) => new Map(r.results.map((s) => [s.recording_id, s])))
      : Promise.resolve(new Map<string, { quality_score: number | null; personal_score: number | null }>()),
  ]);
  // In the order they came out: a collective's songs read as its story.
  return results
    .map((r) => {
      const s = scores.get(r.id);
      return { ...r, quality_score: s?.quality_score ?? null, personal_score: s?.personal_score ?? null, album_id: null, album_title: null, art_key: null, ...places[r.id] };
    })
    .sort((a, b) => (a.released ?? '').localeCompare(b.released ?? '') || a.title.localeCompare(b.title));
}

const WORDS = ['', 'one', 'both', 'three', 'four', 'five', 'six', 'seven', 'eight'];

/** "Songs by all three", for the section's heading. */
export function togetherHeading(members: number): string {
  if (members === 2) return 'Songs by both';
  return `Songs by all ${WORDS[members] ?? members}`;
}
