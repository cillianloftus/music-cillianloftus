/**
 * The home page's shelves beyond the calendar: albums half-rated, best
 * tracks, best singles and EPs, the artists and genres rated highest, and
 * what has been played a lot but never rated. Reads only.
 */

import { artistRank } from './artist-rank';
import { env } from 'cloudflare:workers';
import { albumScores, byRank } from './album-scores';
import { genreIndex } from './genres';
import { artistLines, releaseGroupsByIds, type CreditPart, type ReleaseGroupSummary } from './catalogue';
import { apart } from './apart';

/** Albums by type, best first. */
export async function topByType(userId: string | null, types: string[], limit = 10): Promise<ReleaseGroupSummary[]> {
  // From the user's album scores (album-scores.ts): no query of its own.
  const scores = await albumScores(userId);
  const ids = Object.entries(scores)
    // Rated for itself: a single borrowing its album's score is not among the best singles.
    .filter(([, s]) => types.includes(s.type) && s.own)
    .map(([id]) => id)
    // Fully rated albums rank ahead of a high score on one song (album-scores.ts).
    .sort(byRank(scores))
    .slice(0, limit);
  return byIds(ids, userId);
}

async function byIds(ids: string[], userId: string | null): Promise<ReleaseGroupSummary[]> {
  const albums = new Map((await releaseGroupsByIds(ids, userId)).map((a) => [a.id, a]));
  return ids.map((id) => albums.get(id)).filter((a): a is ReleaseGroupSummary => a !== undefined);
}

export interface InProgress {
  album: ReleaseGroupSummary;
  rated: number;
  total: number;
  /** The first track on the standard edition not rated yet. */
  nextId: string | null;
}

/**
 * Albums started but not finished: some tracks rated, not all. Closest to
 * done first. The counts are the album scores' (standard edition, skits
 * left out of both), so only the next track is looked up, for the albums
 * shown: counting every album's tracks read 43,000 rows.
 */
export async function inProgress(userId: string, limit = 10): Promise<InProgress[]> {
  const chosen = Object.entries(await albumScores(userId))
    .filter(([, s]) => s.tracks !== null && s.rated > 0 && s.rated < s.tracks && s.tracks >= 4)
    .map(([id, s]) => ({ id, rated: s.rated, total: s.tracks! }))
    .sort((a, b) => b.rated / b.total - a.rated / a.total || b.rated - b.total - (a.rated - a.total) || a.id.localeCompare(b.id))
    .slice(0, limit);
  if (chosen.length === 0) return [];
  const { results } = await env.DB.prepare(
    `SELECT c.release_group_id AS id,
            (SELECT t.recording_id FROM track t
             WHERE t.release_id = c.release_id
               AND t.recording_id NOT IN (SELECT recording_id FROM v_recording_score WHERE user_id = ?1)
               AND NOT EXISTS (SELECT 1 FROM recording_kind k WHERE k.recording_id = t.recording_id AND k.kind = 'skit')
             ORDER BY t.disc, t.position LIMIT 1) AS next_id
     FROM v_release_group_canonical c
     WHERE c.release_group_id IN (SELECT value FROM json_each(?2))`,
  )
    .bind(userId, JSON.stringify(chosen.map((c) => c.id)))
    .all<{ id: string; next_id: string | null }>();
  const next = new Map(results.map((r) => [r.id, r.next_id]));
  const albums = new Map((await byIds(chosen.map((c) => c.id), userId)).map((a) => [a.id, a]));
  return chosen.flatMap((c) => (albums.get(c.id) ? [{ album: albums.get(c.id)!, rated: c.rated, total: c.total, nextId: next.get(c.id) ?? null }] : []));
}

export interface TrackCard {
  id: string;
  title: string;
  art_key: string | null;
  album_id: string | null;
  album_title: string | null;
  quality_score: number | null;
  personal_score: number | null;
  plays?: number;
  credits: CreditPart[];
}

async function withCredits<T extends { id: string }>(rows: T[]): Promise<(T & { credits: CreditPart[] })[]> {
  const lines = await artistLines('recording', rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, credits: lines.get(r.id) ?? [] }));
}

/** The cover a track first came out under, then its album's. */
const FIRST_ART = `coalesce((SELECT fa.art_key FROM v_recording_first_art fa WHERE fa.recording_id = r.id), x.art_key)`;

/**
 * Favourite tracks: one per song (versions of one work collapse), best
 * first. The first-release art is looked up for the tracks shown only:
 * per rated track it cost seconds on a full library.
 */
export async function topTracks(userId: string | null, limit = 12): Promise<TrackCard[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, title, coalesce((SELECT fa.art_key FROM v_recording_first_art fa WHERE fa.recording_id = top.id), top.album_art) AS art_key,
            album_id, album_title, quality_score, personal_score
     FROM (
       SELECT * FROM (
         SELECT r.id, r.title, x.art_key AS album_art, g.id AS album_id, g.title AS album_title,
                s.quality_score, s.personal_score,
                row_number() OVER (PARTITION BY coalesce(r.work_id, r.id) ORDER BY s.personal_score DESC) AS n
         FROM v_recording_score s JOIN recording r ON r.id = s.recording_id
         LEFT JOIN v_recording_album ra ON ra.recording_id = r.id
         LEFT JOIN release_group g ON g.id = ra.release_group_id
         LEFT JOIN v_release_group_canonical gc ON gc.release_group_id = g.id
         LEFT JOIN release x ON x.id = gc.release_id
         WHERE s.user_id = ?1)
       WHERE n = 1 ORDER BY personal_score DESC, quality_score DESC LIMIT ?2) top
     ORDER BY personal_score DESC, quality_score DESC`,
  )
    .bind(userId, limit)
    .all<Omit<TrackCard, 'credits'>>();
  return withCredits(results);
}

/** Played most (from listening history) and never rated. */
export async function playedNotRated(userId: string, limit = 10): Promise<TrackCard[]> {
  // Most played first, from the plays alone; then those never rated. Joined
  // to albums, covers and the score view per play, this read 668,000 rows
  // once a year of Spotify history was in (22 Nov: 28,000 counted plays).
  const [{ results: played }, { results: rated }] = await env.DB.batch([
    env.DB.prepare(
      `SELECT recording_id AS id, count(*) AS plays FROM play
       WHERE user_id = ?1 AND counted = 1 AND recording_id IS NOT NULL
       GROUP BY recording_id ORDER BY plays DESC LIMIT 300`,
    ).bind(userId),
    env.DB.prepare(`SELECT DISTINCT entity_id AS id FROM rating WHERE user_id = ?1 AND entity_type = 'recording'`).bind(userId),
  ]) as [D1Result<{ id: string; plays: number }>, D1Result<{ id: string }>];
  const own = new Set(rated.map((r) => r.id));
  // Nothing set apart is ever offered for rating (apart.ts).
  const { recordings: setApart } = await apart();
  const candidates = played.filter((p) => !own.has(p.id) && !setApart.has(p.id)).slice(0, limit * 3);
  if (candidates.length === 0) return [];
  // A score borrowed from another version counts as rated too: checked for these few, by id
  // (the view is worked out for one song with "= ?", whole with IN).
  const scored = await env.DB.batch(
    candidates.map((c) => env.DB.prepare(`SELECT 1 AS yes FROM v_recording_score WHERE recording_id = ?1 AND user_id = ?2`).bind(c.id, userId)),
  );
  const chosen = candidates.filter((_, i) => scored[i]!.results.length === 0).slice(0, limit);
  const cards = await cardsFor(chosen.map((c) => c.id));
  return withCredits(chosen.flatMap((c) => (cards.has(c.id) ? [{ ...cards.get(c.id)!, plays: c.plays }] : [])));
}

/**
 * Songs rated by gut only that most deserve a full rating: the ones rated
 * highest and played most (15 Nov: "recommend stuff that's either high rated
 * or has a lot of streams for deeper considered ratings"). Their gut score
 * out of 100 and plays decide it, a log of plays so 300 plays is not worth
 * ten times 30. Picked from the gut-rated songs' ids and plays alone, then
 * the cards worked out for the few shown.
 */
export async function worthRatingInFull(userId: string, limit = 10): Promise<(TrackCard & { gut: number })[]> {
  const { results: gut } = await env.DB.prepare(
    `WITH latest AS (
       SELECT entity_id AS id, depth, gut_score, max(rated_at) FROM rating
       WHERE user_id = ?1 AND entity_type = 'recording' GROUP BY entity_id
     )
     SELECT l.id, l.gut_score AS gut,
            (SELECT count(*) FROM play p WHERE p.recording_id = l.id AND p.user_id = ?1 AND p.counted = 1) AS plays
     FROM latest l
     WHERE l.depth = 'gut' AND l.gut_score IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM recording_kind k WHERE k.recording_id = l.id AND k.kind = 'skit')`,
  )
    .bind(userId)
    .all<{ id: string; gut: number; plays: number }>();
  const most = Math.max(1, ...gut.map((g) => g.plays));
  const { recordings: setApart } = await apart();
  const top = gut
    .filter((g) => !setApart.has(g.id))
    .map((g) => ({ ...g, worth: g.gut * 10 + 20 * (Math.log1p(g.plays) / Math.log1p(most)) }))
    .sort((a, b) => b.worth - a.worth)
    .slice(0, limit);
  if (top.length === 0) return [];
  const byId = await cardsFor(top.map((t) => t.id));
  const cards = top.flatMap((t) => {
    const card = byId.get(t.id);
    return card ? [{ ...card, plays: t.plays, gut: t.gut }] : [];
  });
  return withCredits(cards);
}

/** Track cards (title, first cover, album) for a few songs, by id: worked out for those shown only. */
async function cardsFor(ids: string[]): Promise<Map<string, Omit<TrackCard, 'credits'>>> {
  if (ids.length === 0) return new Map();
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.title, ${FIRST_ART} AS art_key, g.id AS album_id, g.title AS album_title, NULL AS quality_score, NULL AS personal_score
     FROM json_each(?1) j JOIN recording r ON r.id = j.value
     LEFT JOIN v_recording_album ra ON ra.recording_id = r.id
     LEFT JOIN release_group g ON g.id = ra.release_group_id
     LEFT JOIN v_release_group_canonical gc ON gc.release_group_id = g.id
     LEFT JOIN release x ON x.id = gc.release_id`,
  )
    .bind(JSON.stringify(ids))
    .all<Omit<TrackCard, 'credits'>>();
  return new Map(results.map((r) => [r.id, r]));
}

export interface LovedArtist {
  id: string;
  name: string;
  image_key: string | null;
  art_key: string | null;
  average: number;
  tracks: number;
}

/**
 * Artists rated highest, with at least three rated tracks of their own:
 * ranked by their average as sure as the ratings behind it make it
 * (artist-rank.ts), then their picture and latest cover looked up for the
 * few shown.
 */
export async function lovedArtists(userId: string | null, limit = 12): Promise<LovedArtist[]> {
  const { results } = await env.DB.prepare(
    `SELECT c.artist_id AS id, avg(s.quality_score) AS average, count(*) AS tracks
     FROM artist_credit c
     JOIN v_recording_own_score s ON s.recording_id = c.entity_id AND s.user_id = ?1
     WHERE c.entity_type = 'recording' AND c.role = 'primary'
     GROUP BY c.artist_id HAVING count(*) >= 3`,
  )
    .bind(userId)
    .all<{ id: string; average: number; tracks: number }>();
  const mean = results.length ? results.reduce((sum, r) => sum + r.average * r.tracks, 0) / results.reduce((sum, r) => sum + r.tracks, 0) : 0;
  const top = results
    .map((r) => ({ ...r, rank: artistRank(r.average, r.tracks, mean) }))
    .sort((a, b) => b.rank - a.rank || b.tracks - a.tracks || (a.id < b.id ? -1 : 1))
    .slice(0, limit);
  if (top.length === 0) return [];
  const { results: shown } = await env.DB.prepare(
    `SELECT a.id, a.name,
            (SELECT i.key FROM artist_image i WHERE i.artist_id = a.id AND i.hidden = 0 ORDER BY i.position, i.key LIMIT 1) AS image_key,
            (SELECT x.art_key FROM artist_credit c2 JOIN v_release_group_canonical v ON v.release_group_id = c2.entity_id
             JOIN release x ON x.id = v.release_id JOIN release_group g ON g.id = c2.entity_id
             WHERE c2.artist_id = a.id AND c2.entity_type = 'release_group' AND c2.role = 'primary' AND x.art_key IS NOT NULL
             ORDER BY g.first_release_date DESC LIMIT 1) AS art_key
     FROM artist a WHERE a.id IN (SELECT value FROM json_each(?1))`,
  )
    .bind(JSON.stringify(top.map((t) => t.id)))
    .all<Pick<LovedArtist, 'id' | 'name' | 'image_key' | 'art_key'>>();
  const byId = new Map(shown.map((a) => [a.id, a]));
  return top.flatMap((t) => {
    const a = byId.get(t.id);
    return a ? [{ ...a, average: t.average, tracks: t.tracks }] : [];
  });
}

export interface LovedGenre {
  id: string;
  name: string;
  average: number;
  tracks: number;
}

/**
 * Genres rated highest, with at least three rated tracks: ranked as artists
 * are, each average as sure as the ratings behind it (artist-rank.ts).
 * Which tracks are in each genre comes from the genre index (kept per
 * library state), so only the user's scores are read here, where joining
 * the rated tracks to their genres read about 33,000 rows.
 */
export async function lovedGenres(userId: string | null, limit = 12): Promise<LovedGenre[]> {
  if (!userId) return [];
  const [index, { results: scored }] = await Promise.all([
    genreIndex(),
    env.DB.prepare(`SELECT recording_id AS id, quality_score AS score FROM v_recording_own_score WHERE user_id = ?`)
      .bind(userId)
      .all<{ id: string; score: number }>(),
  ]);
  const scoreOf = new Map(scored.map((s) => [s.id, s.score]));
  const mean = scored.length ? scored.reduce((sum, s) => sum + s.score, 0) / scored.length : null;
  const ranked: { id: string; average: number; tracks: number; rank: number }[] = [];
  for (const [genre, ids] of Object.entries(index.tracks)) {
    let total = 0;
    let tracks = 0;
    for (const id of ids) {
      const s = scoreOf.get(id);
      if (s !== undefined) {
        total += s;
        tracks += 1;
      }
    }
    if (tracks >= 3) ranked.push({ id: genre, average: total / tracks, tracks, rank: artistRank(total / tracks, tracks, mean ?? total / tracks) });
  }
  const top = ranked.sort((a, b) => b.rank - a.rank || b.tracks - a.tracks).slice(0, limit);
  if (top.length === 0) return [];
  const { results: names } = await env.DB.prepare(`SELECT id, name FROM genre WHERE id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(top.map((t) => t.id)))
    .all<{ id: string; name: string }>();
  const nameOf = new Map(names.map((n) => [n.id, n.name]));
  return top.flatMap((t) => (nameOf.has(t.id) ? [{ id: t.id, name: nameOf.get(t.id)!, average: t.average, tracks: t.tracks }] : []));
}
