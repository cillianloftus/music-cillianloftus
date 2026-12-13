/**
 * Every artist with music of their own in the catalogue (credited as the
 * artist on an album or track, not only as a writer or producer), for the
 * artists index: a face for each (their own picture, else their latest
 * cover), how much of theirs is here, and how it scores.
 */

import { artistRank } from './artist-rank';
import { env } from 'cloudflare:workers';
import { byCatalogue, byScores } from './library-cache';

export interface RosterArtist {
  id: string;
  name: string;
  sort_name: string;
  kind: string | null;
  image_key: string | null;
  art_key: string | null;
  created_at: string;
  releases: number;
  rated: number;
  average: number | null;
}

export interface Roster {
  artists: RosterArtist[];
  /** The viewer's average track score, which thin averages are pulled toward. */
  mean: number | null;
}

export type RosterSort = 'score' | 'rated' | 'releases' | 'recent' | 'name';


/**
 * Every artist with music of their own, unordered: one read serves every
 * sort, so a library change rebuilds the list once rather than per order.
 * In two parts kept by what moves them: who the artists are, their faces
 * and releases while the catalogue stands (about 640,000 rows to work
 * out), and the viewer's scores while scores stand (a rating moved the
 * whole list's key before, and every artist was read again).
 */
export async function roster(viewerId: string | null): Promise<Roster> {
  const [artists, { scored, mean }] = await Promise.all([rosterArtists(), rosterScores(viewerId)]);
  return {
    artists: artists.map((a) => {
      const s = scored[a.id];
      return { ...a, rated: s?.[1] ?? 0, average: s?.[0] ?? null };
    }),
    mean,
  };
}

/**
 * The artists as the catalogue has them. The newest cover is picked from
 * canonical editions worked out once for the whole library; asked per
 * artist, the canonical view was re-derived for every album each time
 * (some 1.5M rows read per build).
 */
function rosterArtists(): Promise<Omit<RosterArtist, 'rated' | 'average'>[]> {
  return byCatalogue('roster-artists:v1', async () => {
    const { results } = await env.DB.prepare(
      `WITH own AS (
         -- One pass over the credits: who has music of their own, and how many releases.
         SELECT artist_id, sum(entity_type = 'release_group') AS releases
         FROM artist_credit WHERE role = 'primary' AND entity_type IN ('release_group', 'recording')
         GROUP BY artist_id
       ),
       canon AS MATERIALIZED (SELECT release_group_id, release_id FROM v_release_group_canonical),
       -- Their newest album with a cover; max() picks the art_key of the row it chooses.
       covers AS (
         SELECT c.artist_id, r.art_key, max(coalesce(g.first_release_date, '')) AS released
         FROM artist_credit c
         JOIN canon v ON v.release_group_id = c.entity_id
         JOIN release r ON r.id = v.release_id AND r.art_key IS NOT NULL
         JOIN release_group g ON g.id = c.entity_id
         WHERE c.entity_type = 'release_group' AND c.role = 'primary'
         GROUP BY c.artist_id
       )
       SELECT a.id, a.name, a.sort_name, a.kind, a.created_at,
              (SELECT i.key FROM artist_image i WHERE i.artist_id = a.id AND i.hidden = 0 ORDER BY i.position, i.key LIMIT 1) AS image_key,
              covers.art_key,
              own.releases
       FROM artist a JOIN own ON own.artist_id = a.id
       LEFT JOIN covers ON covers.artist_id = a.id`,
    ).all<Omit<RosterArtist, 'rated' | 'average'>>();
    return results;
  });
}

/** The viewer's average song score and songs rated, by artist ([average, rated]), and their mean. */
function rosterScores(viewerId: string | null): Promise<{ scored: Record<string, [number, number]>; mean: number | null }> {
  return byScores('roster-scores:v1', viewerId, async () => {
    const [scored, norm] = await env.DB.batch([
      // Grouped once, not a scoring subquery per artist (thousands of them).
      env.DB.prepare(
        `SELECT c.artist_id AS id, avg(s.quality_score) AS average, count(*) AS rated
         FROM artist_credit c JOIN v_recording_own_score s ON s.recording_id = c.entity_id AND s.user_id = ?1
         WHERE c.entity_type = 'recording' AND c.role = 'primary' GROUP BY c.artist_id`,
      ).bind(viewerId),
      env.DB.prepare(`SELECT avg(quality_score) AS mean FROM v_recording_own_score WHERE user_id = ?1`).bind(viewerId),
    ]);
    return {
      scored: Object.fromEntries((scored!.results as { id: string; average: number; rated: number }[]).map((r) => [r.id, [r.average, r.rated]])),
      mean: (norm!.results[0] as { mean: number | null } | undefined)?.mean ?? null,
    };
  });
}

/** Like SQLite's NOCASE: ASCII letters fold, everything else compares as is. */
const nocase = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const byName = (a: RosterArtist, b: RosterArtist) => {
  const x = nocase(a.sort_name), y = nocase(b.sort_name);
  return x < y ? -1 : x > y ? 1 : 0;
};
/** Higher first, missing last. */
const desc = (x: number | null, y: number | null) => (x === y ? 0 : x === null ? 1 : y === null ? -1 : y - x);

/**
 * The roster in one order. By score, each average is as sure as the
 * ratings behind it (artist-rank.ts), so one 99 does not outrank twenty
 * tracks averaging 95; the unrated follow, by how much of theirs is here.
 */
export function sortRoster({ artists, mean }: Roster, sort: RosterSort): RosterArtist[] {
  const weighed = (a: RosterArtist) =>
    a.average === null ? null : mean === null ? a.average : artistRank(a.average, a.rated, mean);
  const orders: Record<RosterSort, (a: RosterArtist, b: RosterArtist) => number> = {
    score: (a, b) => desc(weighed(a), weighed(b)) || b.rated - a.rated || b.releases - a.releases || byName(a, b),
    rated: (a, b) => b.rated - a.rated || desc(a.average, b.average) || b.releases - a.releases || byName(a, b),
    releases: (a, b) => b.releases - a.releases || desc(a.average, b.average) || byName(a, b),
    recent: (a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0) || byName(a, b),
    name: byName,
  };
  return [...artists].sort(orders[sort]);
}

/** The letter an artist files under: A–Z, or # for anything else. */
export function initial(sortName: string): string {
  const first = sortName.normalize('NFKD').replace(/\p{M}/gu, '').trim().charAt(0).toUpperCase();
  return /[A-Z]/.test(first) ? first : '#';
}
