/**
 * Every album score of one user, worked out once per state of the scores
 * and kept (byScores). Pages read album scores from here, never by joining
 * v_release_score, which is built whole however few albums are asked about.
 * Since 13 Dec the map is not read from the view at all but worked out from
 * its parts (workOutAlbumScores): the rebuild after each rating read
 * 110,000 rows, now about 10,000.
 */

import { env } from 'cloudflare:workers';
import { byCatalogueMap, byScores } from './library-cache';
import { rankAnchor } from './rank-anchor';
import { blendAlbum, tracksScore, type RatedTrack, type TrackKind } from './scoring';
import { activeWeights } from './weights';

export interface ScoredAlbum {
  quality: number;
  personal: number;
  rated: number;
  tracks: number | null;
  type: string;
  /** The album's first release date, as stored (any precision). */
  released: string | null;
  /** What albums are ranked by (rankScore): the score, as sure as its rating is complete. */
  rank: number;
  /**
   * Rated for itself: a song of its own or the album as a whole. A single
   * whose song only borrows its album's score (inherited.ts) is not, and
   * ranks below every album that is (Runaway among the best singles, 16 Nov).
   */
  own: boolean;
}

export type AlbumScores = Record<string, ScoredAlbum>;

/**
 * How an album ranks: its score, pulled toward the ranking anchor (halfway
 * between 70 and the user's average album, rank-anchor.ts) by
 * how much of it is not rated yet. Every track rated, it ranks at its
 * score; one of twelve rated, mostly at the average, so a 97 with every
 * track rated outranks a 100 on one song. The square root lets a few
 * tracks count for a fair amount. An album rated only as a whole counts as
 * half rated. Scores shown are never changed; only the order. Pure.
 *
 * Then, for albums scored about the same, the more fully considered one
 * first: up to CONSIDERED points more for the share of its songs rated in
 * full rather than by gut. A fully considered 98 is more of a 98 than one
 * mostly by gut (I Didn't Mean To Haunt You, every song in full, 97.5;
 * Ants From Up There, two of ten, 97.9; 15 Nov). Never less: an album
 * rated by gut keeps its score and its place against everything not as
 * close.
 */
export const CONSIDERED = 1;

export function rankScore(score: number, rated: number, tracks: number | null, average: number, considered = 0): number {
  const share = rated === 0 ? 0.5 : !tracks || tracks <= 0 ? 1 : Math.min(1, rated / tracks);
  const anchor = rankAnchor(average);
  return anchor + (score - anchor) * Math.sqrt(share) + CONSIDERED * Math.max(0, Math.min(1, considered));
}

/** An album's place in the catalogue, kept while the catalogue stands: what its score is made of. */
interface AlbumShape {
  /** Every recording on its standard edition (the hand-picked one, else v_release_group_canonical's). */
  tracks: string[];
  released: string | null;
  type: string;
}

const CHUNK = 1000;

/** Rows for ids, a thousand at a time (one bound JSON list each). */
async function inChunks<R>(ids: string[], sql: string): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { results } = await env.DB.prepare(sql).bind(JSON.stringify(ids.slice(i, i + CHUNK))).all<R>();
    out.push(...results);
  }
  return out;
}

/** Every album each song is on, any edition. */
async function songAlbums(ids: string[]): Promise<Record<string, string[]>> {
  const rows = await inChunks<{ id: string; g: string }>(
    ids,
    `SELECT DISTINCT t.recording_id AS id, x.release_group_id AS g
     FROM json_each(?1) j JOIN track t ON t.recording_id = j.value JOIN release x ON x.id = t.release_id`,
  );
  const out: Record<string, string[]> = {};
  for (const r of rows) (out[r.id] ??= []).push(r.g);
  return out;
}

/** Each album's standard edition's songs, its date, and its kind. The canonical view narrowed by id reads a few rows an album. */
async function albumShapes(ids: string[]): Promise<Record<string, AlbumShape>> {
  const rows = await inChunks<{ id: string; tracks: string; released: string | null; type: string }>(
    ids,
    `SELECT c.release_group_id AS id, g.first_release_date AS released,
            -- Holiday and Demo albums (0086, 0091) rank on their own, not among albums.
            CASE WHEN EXISTS (SELECT 1 FROM album_holiday h WHERE h.release_group_id = g.id) THEN 'holiday'
                 WHEN EXISTS (SELECT 1 FROM album_demo d WHERE d.release_group_id = g.id) THEN 'demo' ELSE g.type END AS type,
            (SELECT json_group_array(DISTINCT t.recording_id) FROM track t WHERE t.release_id = c.release_id) AS tracks
     FROM v_release_group_canonical c JOIN release_group g ON g.id = c.release_group_id
     WHERE c.release_group_id IN (SELECT value FROM json_each(?1))`,
  );
  return Object.fromEntries(rows.map(({ id, tracks, ...rest }) => [id, { ...rest, tracks: JSON.parse(tracks) as string[] }]));
}

export async function albumScores(userId: string | null): Promise<AlbumScores> {
  if (!userId) return {};
  // (Not 'album-scores': standing.ts keeps its own list under that name.)
  // By the scores stamp, not the library's: an import changes no score.
  return byScores('album-score-map:v8', userId, () => workOutAlbumScores(userId));
}

/**
 * v_release_score, worked out here from its parts (scoring.ts tracksScore
 * and blendAlbum, which the parity test holds to the view). The view is
 * built whole however it is asked (91,000 rows on 13 Dec, 81,000 for one
 * album), and every rating rebuilt it. Here a rating reads the songs'
 * scores (4,500) and a few small tables; what the catalogue says (which
 * albums a song is on, each album's songs) is kept while the catalogue
 * stands, and grows by the song just rated.
 */
async function workOutAlbumScores(userId: string): Promise<AlbumScores> {
  const [{ results: songs }, { results: ratedRows }, { results: albumRows }, { results: kindRows }, offset, weights] = await Promise.all([
    // Every song's score, rated or borrowed by a version (skits have none), and its length.
    env.DB.prepare(
      `SELECT s.recording_id AS id, s.quality_score AS q, r.length_ms AS length
       FROM v_recording_score s JOIN recording r ON r.id = s.recording_id
       WHERE s.user_id = ?1`,
    )
      .bind(userId)
      .all<{ id: string; q: number; length: number | null }>(),
    // What was rated for itself, and whether ever in full: the "own" and "considered" of a ranking.
    env.DB.prepare(
      `SELECT entity_type AS type, entity_id AS id, max(depth = 'detailed') AS full
       FROM rating WHERE user_id = ?1 GROUP BY entity_type, entity_id`,
    )
      .bind(userId)
      .all<{ type: string; id: string; full: number }>(),
    // Albums rated as a whole, as v_release_score's album part has them.
    env.DB.prepare(
      `SELECT entity_id AS id, album_composite AS composite, gut_score AS gut, impact
       FROM v_latest_rating_axes WHERE user_id = ?1 AND entity_type = 'release_group'`,
    )
      .bind(userId)
      .all<{ id: string; composite: number | null; gut: number | null; impact: number | null }>(),
    env.DB.prepare(`SELECT recording_id AS id, kind FROM recording_kind`).all<{ id: string; kind: TrackKind }>(),
    env.DB.prepare(`SELECT gut_offset FROM v_gut_calibration WHERE user_id = ?1`).bind(userId).first<number>('gut_offset'),
    activeWeights(userId),
  ]);

  const ratedSongs = ratedRows.filter((r) => r.type === 'recording');
  const songIds = [...new Set([...songs.map((s) => s.id), ...ratedSongs.map((r) => r.id)])];
  const onAlbums = await byCatalogueMap('song-albums:v1', songIds, songAlbums);
  const albumIds = new Set(albumRows.map((a) => a.id));
  for (const id of songIds) for (const g of onAlbums[id] ?? []) albumIds.add(g);
  const shapes = await byCatalogueMap('album-shape:v1', [...albumIds], albumShapes);

  const kinds: Record<string, TrackKind> = Object.fromEntries(kindRows.map((k) => [k.id, k.kind]));
  // Each album's rated songs on its standard edition: a song on the album
  // only through another edition (a deluxe's bonus track) does not count.
  const ratedOn = new Map<string, RatedTrack[]>();
  for (const s of songs) {
    for (const g of onAlbums[s.id] ?? []) {
      if (!shapes[g]?.tracks.includes(s.id)) continue;
      const list = ratedOn.get(g) ?? ratedOn.set(g, []).get(g)!;
      list.push({ id: s.id, q: s.q, ...(s.length == null ? {} : { length: s.length }) });
    }
  }
  // Songs rated for themselves, on any edition, and how many of them ever in full.
  const own = new Set(ratedRows.filter((r) => r.type === 'release_group').map((r) => r.id));
  const inFull = new Map<string, number>();
  for (const r of ratedSongs) {
    for (const g of onAlbums[r.id] ?? []) {
      own.add(g);
      if (r.full) inFull.set(g, (inFull.get(g) ?? 0) + 1);
    }
  }
  // An album's own score and impact. Two ratings saved at the same moment
  // are both its latest; the view takes the higher of each, and so here.
  const albumPart = new Map<string, { score: number | null; impact: number | null }>();
  for (const a of albumRows) {
    const base = a.composite ?? (a.gut == null ? null : a.gut + (offset ?? 0));
    const score = base == null ? null : 10 * base;
    const was = albumPart.get(a.id);
    const higher = (x: number | null | undefined, y: number | null) => (x == null ? y : y == null ? x : Math.max(x, y));
    albumPart.set(a.id, { score: higher(was?.score, score), impact: higher(was?.impact, a.impact) });
  }

  const scored: [string, Omit<ScoredAlbum, 'rank' | 'own'>][] = [];
  for (const id of albumIds) {
    const shape = shapes[id];
    if (!shape) continue;
    const rated = ratedOn.get(id) ?? [];
    const part = albumPart.get(id);
    const score = blendAlbum(tracksScore(rated, kinds, weights), part?.score ?? null, part?.impact ?? null, weights);
    if (!score) continue;
    scored.push([
      id,
      {
        quality: score.quality,
        personal: score.personal,
        rated: rated.length,
        tracks: shape.tracks.filter((t) => kinds[t] !== 'skit').length,
        type: shape.type,
        released: shape.released,
      },
    ]);
  }

  const average = scored.length ? scored.reduce((sum, [, s]) => sum + s.quality, 0) / scored.length : 0;
  return Object.fromEntries(
    scored.map(([id, score]) => {
      const considered = score.tracks ? (inFull.get(id) ?? 0) / score.tracks : 0;
      const isOwn = own.has(id);
      // Borrowed only: below everything rated for itself, in score order among its kind.
      const rank = rankScore(score.quality, score.rated, score.tracks, average, considered) - (isOwn ? 0 : 1000);
      return [id, { ...score, rank, own: isOwn }];
    }),
  );
}

/** Best first by rank (ties by score, then id, so the order is stable). */
export function byRank(scores: AlbumScores): (a: string, b: string) => number {
  return (a, b) => {
    const x = scores[a];
    const y = scores[b];
    if (!x || !y) return (x ? 0 : 1) - (y ? 0 : 1);
    return y.rank - x.rank || y.quality - x.quality || (a < b ? -1 : a > b ? 1 : 0);
  };
}

/** Rows given their scores from the map, as the view's LEFT JOIN gave them. */
export function withScores<T extends { id: string }>(
  rows: T[],
  scores: AlbumScores,
): (T & { quality_score: number | null; personal_score: number | null; rank_score: number | null; completeness: Completeness | null })[] {
  return rows.map((row) => ({
    ...row,
    quality_score: scores[row.id]?.quality ?? null,
    personal_score: scores[row.id]?.personal ?? null,
    rank_score: scores[row.id]?.rank ?? null,
    completeness: completenessOf(scores[row.id]),
  }));
}

/** How much of an album is rated, for the mark beside its score (Score.astro). */
export interface Completeness {
  rated: number;
  of: number;
}

/** How much of an album is rated, or null when all of it is (or its length is unknown). */
export function completenessOf(score: ScoredAlbum | undefined): Completeness | null {
  if (!score || !score.tracks || score.rated >= score.tracks) return null;
  return { rated: score.rated, of: score.tracks };
}
