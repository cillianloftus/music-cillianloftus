/**
 * The rating queue (ARCHITECTURE.md §7): an inbox, one item at a time.
 * Ordering is the feature. Current preference, highest first:
 *
 *   0. opened in Spotify from the queue and not rated since (the loop)
 *   1. high play count with no rating (albums, and songs on their own):
 *      what has been listened to most and never rated comes first
 *   2. albums by artists already rated highly
 *   3. gut-rated 8 or above with no detailed breakdown
 *   4. recently added
 *   5. albums with some tracks rated but no album rating
 *   6. everything else unrated
 *
 * Skipped items sink below everything unskipped, oldest skip first, so a
 * skip deprioritises without hiding. Thresholds are starting positions.
 */

import { env } from 'cloudflare:workers';
import { splitVersion } from './versions';
import { apart } from './apart';
import { albumScores } from './album-scores';
import { byCatalogue, byDay, byScores } from './library-cache';

export const QUEUE_RULES = {
  highlyRatedArtist: 80,
  highPlayCount: 10,
  examineGutAtLeast: 8,
  recentDays: 30,
  /** A handoff older than this no longer jumps the queue. */
  handoffHours: 48,
} as const;

export type QueueEntity = 'release_group' | 'recording';

export type QueueReason =
  | { tier: 0; kind: 'handoff' }
  | { tier: 1; kind: 'plays'; plays: number }
  | { tier: 2; kind: 'artist'; artist: string; score: number }
  | { tier: 3; kind: 'examine'; gut: number }
  | { tier: 4; kind: 'recent' }
  | { tier: 5; kind: 'partial'; rated: number }
  | { tier: 6; kind: 'unrated' };

export interface QueueEntry {
  entity_type: QueueEntity;
  entity_id: string;
  reason: QueueReason;
  skipped: boolean;
}

/** An item worth rating, as kept: what moves only with the library. */
interface Item {
  entity_type: QueueEntity;
  entity_id: string;
  /** The tier before the clock: 4 (recent) is decided on each visit, from created_at. */
  base: number;
  artist_name: string | null;
  artist_score: number | null;
  plays: number;
  gut: number | null;
  rated_track_count: number | null;
  created_at: string | null;
  /** The item's latest rating, for whether a handoff came after it. */
  rated_at: string | null;
}

interface Row extends Item {
  tier: number;
  handed_off: boolean;
  skipped: boolean;
  skipped_at: string | null;
}

/** An album as the catalogue has it: what decides its place, bar ratings and plays. */
interface CatalogueAlbum {
  id: string;
  created_at: string | null;
  artist_name: string | null;
  /** Its primary artists, for the best of their averages. */
  artists: string[];
}

/**
 * Every album worth offering for rating, as the catalogue has it: released,
 * not a bootleg waiting to be cleared, not a remix single. Kept while the
 * catalogue stands, so a rating does not read it again (about 100,000 rows).
 */
function catalogueAlbums(): Promise<CatalogueAlbum[]> {
  return byCatalogue('queue-albums:v1', async () => {
    const { results } = await env.DB.prepare(
      `SELECT g.id, g.title, g.type, g.created_at,
              (SELECT coalesce(c.credited_as, a.name) FROM artist_credit c JOIN artist a ON a.id = c.artist_id
               WHERE c.entity_type = 'release_group' AND c.entity_id = g.id AND c.role = 'primary'
               ORDER BY c.position LIMIT 1) AS artist_name,
              (SELECT json_group_array(c.artist_id) FROM artist_credit c
               WHERE c.entity_type = 'release_group' AND c.entity_id = g.id AND c.role = 'primary') AS artists
       FROM release_group g
       WHERE g.status = 'released'
         -- Bootlegs waiting to be cleared are not worth a rating.
         AND (coalesce(g.official, 1) = 1 OR g.keep_unofficial = 1)`,
    ).all<{ id: string; title: string | null; type: string | null; created_at: string | null; artist_name: string | null; artists: string }>();
    return (
      results
        // A remix single or EP is a version of a song rated elsewhere, not a record to rate.
        .filter((row) => !(row.type === 'single' || row.type === 'ep') || !row.title || splitVersion(row.title).version === null)
        .map((row) => ({ id: row.id, created_at: row.created_at, artist_name: row.artist_name, artists: JSON.parse(row.artists) as string[] }))
    );
  });
}

/** A user's latest rating of something: when, and its gut score if gut only. */
interface Latest {
  entity_type: string;
  entity_id: string;
  rated_at: string;
  /** Gut score of a gut-only latest rating at examineGutAtLeast or above, skits aside; else null. */
  examine: number | null;
}

/**
 * The latest rating of everything this user has rated, kept while scores
 * stand: which albums are rated, which songs played often are, and the gut
 * ratings to examine, read once (about 2 rows a rating) where the queue
 * read them through the views.
 */
function latestRatings(userId: string): Promise<Latest[]> {
  return byScores('queue-latest:v1', userId, async () => {
    const { results } = await env.DB.prepare(
      `SELECT r.entity_type, r.entity_id, r.rated_at,
              CASE WHEN r.depth = 'gut' AND r.gut_score >= ?2
                    AND NOT EXISTS (SELECT 1 FROM recording_kind k WHERE k.recording_id = r.entity_id AND k.kind = 'skit')
                   THEN r.gut_score END AS examine
       FROM rating r
       WHERE r.user_id = ?1
         AND r.rated_at = (SELECT max(x.rated_at) FROM rating x
                           WHERE x.user_id = ?1 AND x.entity_type = r.entity_type AND x.entity_id = r.entity_id)`,
    )
      .bind(userId, QUEUE_RULES.examineGutAtLeast)
      .all<Latest>();
    return results;
  });
}

function reasonFor(row: Row): QueueReason {
  if (row.handed_off) return { tier: 0, kind: 'handoff' };
  switch (row.tier) {
    case 1:
      return { tier: 1, kind: 'plays', plays: row.plays };
    case 2:
      return { tier: 2, kind: 'artist', artist: row.artist_name ?? 'this artist', score: Math.round(row.artist_score ?? 0) };
    case 3:
      return { tier: 3, kind: 'examine', gut: row.gut ?? 0 };
    case 4:
      return { tier: 4, kind: 'recent' };
    case 5:
      return { tier: 5, kind: 'partial', rated: row.rated_track_count ?? 0 };
    default:
      return { tier: 6, kind: 'unrated' };
  }
}

/**
 * Songs this listener has played at least highPlayCount times, skits
 * aside, with their plays: kept for the day, since counting them reads
 * every counted play (68,000 rows) and a day's listening late only delays
 * a song reaching the queue. Which of them are rated is decided on each
 * reading (playedUnrated), so a rating takes one off at once.
 */
function playedOften(userId: string): Promise<Record<string, number>> {
  return byDay(`queue-played-often:v1:${userId}`, async () => {
    const { results } = await env.DB.prepare(
      `SELECT p.recording_id AS id, count(*) AS plays
       FROM play p
       WHERE p.user_id = ?1 AND p.counted = 1 AND p.recording_id IS NOT NULL
       GROUP BY p.recording_id
       HAVING count(*) >= ?2
          AND NOT EXISTS (SELECT 1 FROM recording_kind k WHERE k.recording_id = p.recording_id AND k.kind = 'skit')`,
    )
      .bind(userId, QUEUE_RULES.highPlayCount)
      .all<{ id: string; plays: number }>();
    return Object.fromEntries(results.map((r) => [r.id, r.plays]));
  });
}

/**
 * Songs this listener has played at least highPlayCount times and never
 * rated, with their plays: [id, plays], most played first, at most 200.
 */
export async function playedUnrated(userId: string): Promise<[string, number][]> {
  const [often, latest] = await Promise.all([playedOften(userId), latestRatings(userId)]);
  const rated = new Set(latest.filter((l) => l.entity_type === 'recording').map((l) => l.entity_id));
  return Object.entries(often)
    .filter(([id]) => !rated.has(id))
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, 200);
}

/** Each artist's average song score (primary credits), by artist: kept while scores stand. */
export function artistAverages(userId: string): Promise<Record<string, number>> {
  return byScores('queue-artist-averages:v1', userId, async () => {
    const { results } = await env.DB.prepare(
      `SELECT c.artist_id AS id, avg(s.quality_score) AS score
       FROM artist_credit c
       JOIN v_recording_score s ON s.recording_id = c.entity_id AND s.user_id = ?1
       WHERE c.entity_type = 'recording' AND c.role = 'primary'
       GROUP BY c.artist_id`,
    )
      .bind(userId)
      .all<{ id: string; score: number }>();
    return Object.fromEntries(results.map((r) => [r.id, r.score]));
  });
}

/**
 * Each album's counted plays (its standard edition's songs), by album: kept
 * for the day. It only sorts albums into tiers (played ten times or more), so
 * a day's listening late is no loss, where working it out read 285,000 rows.
 */
export function albumPlays(userId: string): Promise<Record<string, number>> {
  return byDay(`queue-album-plays:v1:${userId}`, async () => {
    const { results } = await env.DB.prepare(
      `SELECT cc.release_group_id AS id, count(*) AS plays
       FROM play p
       JOIN track t ON t.recording_id = p.recording_id
       JOIN v_release_group_canonical cc ON cc.release_id = t.release_id
       WHERE p.user_id = ?1 AND p.counted = 1
       GROUP BY cc.release_group_id`,
    )
      .bind(userId)
      .all<{ id: string; plays: number }>();
    return Object.fromEntries(results.map((r) => [r.id, r.plays]));
  });
}

/**
 * Everything unrated worth offering, with what orders it: albums (their
 * artist, plays, songs rated), gut ratings to examine, and songs played
 * often. Handoffs, skips and the "recent" tier are not here: they move
 * without the library (a skip, a tap, the clock) and are put in on each
 * visit (ratingQueue). Put together from parts each kept by what moves
 * it (the catalogue, scores, the day), so after a rating only the ratings
 * and scores are read again, not the albums and plays (300,000 rows).
 */
async function queueItems(userId: string): Promise<Item[]> {
  const [albums, latest, scores, played, artists, plays] = await Promise.all([
    catalogueAlbums(),
    latestRatings(userId),
    albumScores(userId),
    playedUnrated(userId),
    artistAverages(userId),
    albumPlays(userId),
  ]);
  const key = (type: string, id: string) => `${type} ${id}`;
  const ratedAt = new Map(latest.map((l) => [key(l.entity_type, l.entity_id), l.rated_at]));
  const items: Item[] = [];
  for (const album of albums) {
    if (ratedAt.has(key('release_group', album.id))) continue;
    const albumPlays = plays[album.id] ?? 0;
    const averages = album.artists.map((id) => artists[id]).filter((s): s is number => s != null);
    const artistScore = averages.length ? Math.max(...averages) : null;
    const rated = scores[album.id]?.rated ?? 0;
    const ratedTracks = rated > 0 ? rated : null;
    items.push({
      entity_type: 'release_group',
      entity_id: album.id,
      base:
        albumPlays >= QUEUE_RULES.highPlayCount ? 1
        : artistScore !== null && artistScore >= QUEUE_RULES.highlyRatedArtist ? 2
        : ratedTracks !== null ? 5
        : 6,
      artist_name: album.artist_name,
      artist_score: artistScore,
      plays: albumPlays,
      gut: null,
      rated_track_count: ratedTracks,
      created_at: album.created_at,
      rated_at: null,
    });
  }
  // Believed excellent but not yet examined.
  for (const l of latest) {
    if (l.examine === null) continue;
    items.push({
      entity_type: l.entity_type as QueueEntity,
      entity_id: l.entity_id,
      base: 3,
      artist_name: null,
      artist_score: null,
      plays: 0,
      gut: l.examine,
      rated_track_count: null,
      created_at: l.rated_at,
      rated_at: l.rated_at,
    });
  }
  for (const [id, n] of played) {
    items.push({
      entity_type: 'recording',
      entity_id: id,
      base: 1,
      artist_name: null,
      artist_score: null,
      plays: n,
      gut: null,
      rated_track_count: null,
      created_at: null,
      rated_at: null,
    });
  }
  return items;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** SQLite's order: NULL below everything. */
function compare(a: string | number | null, b: string | number | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a < b ? -1 : 1;
}

/**
 * The queue's order, as it was in SQL: handoffs first, then unskipped
 * before skipped (oldest skip first), by tier, the much played by plays,
 * then artist score, plays, newest, and id. Pure.
 */
export function queueOrder(a: Row, b: Row): number {
  return (
    compare(Number(b.handed_off), Number(a.handed_off)) ||
    compare(Number(a.skipped), Number(b.skipped)) ||
    compare(a.skipped_at, b.skipped_at) ||
    compare(a.tier, b.tier) ||
    compare(b.tier === 1 ? b.plays : null, a.tier === 1 ? a.plays : null) ||
    compare(b.artist_score, a.artist_score) ||
    compare(b.plays, a.plays) ||
    compare(b.created_at, a.created_at) ||
    compare(a.entity_id, b.entity_id)
  );
}

export async function ratingQueue(userId: string, now = Date.now()): Promise<QueueEntry[]> {
  const [items, marks, setApart] = await Promise.all([
    queueItems(userId),
    // Handoffs and skips, read on every visit: a tap or a skip moves them, not the library.
    env.DB.batch([
      env.DB.prepare(`SELECT entity_type, entity_id, opened_at FROM queue_handoff WHERE user_id = ?1`).bind(userId),
      env.DB.prepare(`SELECT entity_type, entity_id, skipped_at FROM queue_skip WHERE user_id = ?1`).bind(userId),
    ]),
    apart(),
  ]);
  const key = (type: string, id: string) => `${type} ${id}`;
  const opened = new Map((marks[0]!.results as { entity_type: string; entity_id: string; opened_at: string | null }[]).map((h) => [key(h.entity_type, h.entity_id), h.opened_at]));
  const skips = new Map((marks[1]!.results as { entity_type: string; entity_id: string; skipped_at: string | null }[]).map((k) => [key(k.entity_type, k.entity_id), k.skipped_at]));
  const handoffSince = iso(now - QUEUE_RULES.handoffHours * 3600_000);
  const recentSince = iso(now - QUEUE_RULES.recentDays * 86_400_000);
  const rows: Row[] = items
    // A friend's music set apart is never offered for rating (apart.ts).
    .filter((item) => !(item.entity_type === 'recording' ? setApart.recordings : setApart.albums).has(item.entity_id))
    .map((item) => {
      const openedAt = opened.get(key(item.entity_type, item.entity_id)) ?? null;
      const skippedAt = skips.get(key(item.entity_type, item.entity_id)) ?? null;
      // Recently added sits between the artist tier and the half-rated.
      const tier =
        item.base >= 5 && item.created_at !== null && item.created_at >= recentSince ? 4 : item.base;
      return {
        ...item,
        tier,
        handed_off: openedAt !== null && openedAt >= handoffSince && openedAt > (item.rated_at ?? ''),
        skipped: skippedAt !== null && skippedAt > (openedAt ?? ''),
        skipped_at: skippedAt,
      };
    });
  rows.sort(queueOrder);
  return rows.map((row) => ({
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    reason: reasonFor(row),
    skipped: row.skipped,
  }));
}

export async function skip(userId: string, entityType: QueueEntity, entityId: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO queue_skip (user_id, entity_type, entity_id) VALUES (?, ?, ?)
     ON CONFLICT (user_id, entity_type, entity_id) DO UPDATE SET
       skip_count = skip_count + 1,
       skipped_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
  )
    .bind(userId, entityType, entityId)
    .run();
}

export async function recordHandoff(userId: string, entityType: QueueEntity, entityId: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO queue_handoff (user_id, entity_type, entity_id) VALUES (?, ?, ?)
     ON CONFLICT (user_id, entity_type, entity_id) DO UPDATE SET
       opened_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
  )
    .bind(userId, entityType, entityId)
    .run();
}
