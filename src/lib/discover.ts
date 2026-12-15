/**
 * Finding patterns in the ratings nobody thought to ask about.
 *
 * Nothing here is a fixed chart. Every rated track is described by what is
 * known about it (who produced it, who wrote it, its genres, label, year,
 * length, place on the album, guests, plays, the artist's age, the axes,
 * when it was rated), and every group those facts form is compared with
 * everything else, every number is correlated with the score, and every
 * album is searched for the track that doesn't fit. Each candidate gets a
 * strength (roughly a t statistic: how far from the rest, against how much
 * the scores vary and how many tracks back it), weak ones are dropped, and
 * the strongest few, spread across different kinds, are written up as
 * sentences. So the page says whatever the data says, and changes as the
 * ratings do.
 *
 * The same engine runs over one artist's tracks for their page.
 */

import { artistRank } from './artist-rank';
import { env } from 'cloudflare:workers';
import { albumScores } from './album-scores';
import { byDayMap, byScores } from './library-cache';
import { encodeDefinition } from './query/builder';
import type { Where } from './query/schema';

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

export interface Credit {
  id: string;
  name: string;
  role: string;
  label: string;
  family: string;
  position: number;
  born: string | null;
}

export interface TrackFact {
  id: string;
  title: string;
  score: number;
  ratedAt: string | null;
  lengthMs: number | null;
  albumId: string | null;
  albumTitle: string | null;
  albumType: string | null;
  released: string | null;
  position: number | null;
  size: number | null;
  /** On the album only in a deluxe or other edition, not the standard one. */
  extra: boolean;
  label: string | null;
  credits: Credit[];
  genres: { id: string; name: string }[];
  plays: number;
  axes: { arrangement: number | null; sound: number | null; songwriting: number | null; lyrics: number | null; performance: number | null; originality: number | null };
  /** The quick gut score (out of 100) given alongside a considered rating, if any. */
  gut: number | null;
  /** From Deezer and ListenBrainz (migration 0054): tempo, replay gain (more negative, louder), explicit, everyone's listeners. */
  bpm: number | null;
  loudness: number | null;
  explicit: boolean | null;
  listeners: number | null;
}

interface Row {
  id: string;
  title: string;
  score: number;
  rated_at: string | null;
  length_ms: number | null;
  album_id: string | null;
  album_title: string | null;
  album_type: string | null;
  released: string | null;
  position: number | null;
  size: number | null;
  on_album: number;
  label: string | null;
  credits: string | null;
  genres: string | null;
  plays: number;
  arrangement: number | null;
  sound: number | null;
  songwriting: number | null;
  lyrics: number | null;
  performance: number | null;
  originality: number | null;
  gut_score: number | null;
  bpm: number | null;
  loudness: number | null;
  explicit: number | null;
  listener_count: number | null;
}

/**
 * Everything known about each rated track; one artist's, album's or genre's
 * when given: the library's facts (kept), narrowed by a few index seeks.
 * Worked out on its own, each album, artist and genre page built the whole
 * score view again (5,600 rows a page, 685 pages a day).
 */
export async function trackFacts(userId: string, scope: { artistId?: string; albumId?: string; genreId?: string } = {}): Promise<TrackFact[]> {
  const all = await libraryFacts(userId);
  if (!scope.artistId && !scope.albumId && !scope.genreId) return all;
  const inScope = await scopedRecordings(scope, all);
  return all.filter((f) => inScope.has(f.id));
}

/** The recordings an artist, album or genre covers, as trackFacts's scope meant them. */
async function scopedRecordings(scope: { artistId?: string; albumId?: string; genreId?: string }, facts: TrackFact[]): Promise<Set<string>> {
  if (scope.artistId) {
    const { results } = await env.DB.prepare(
      `SELECT entity_id AS id FROM artist_credit WHERE artist_id = ? AND entity_type = 'recording' AND role IN ('primary', 'featured')`,
    )
      .bind(scope.artistId)
      .all<{ id: string }>();
    return new Set(results.map((r) => r.id));
  }
  if (scope.albumId) {
    // Every edition's tracks: the deluxe's too.
    const { results } = await env.DB.prepare(
      `SELECT t.recording_id AS id FROM release r JOIN track t ON t.release_id = r.id WHERE r.release_group_id = ?`,
    )
      .bind(scope.albumId)
      .all<{ id: string }>();
    return new Set(results.map((r) => r.id));
  }
  // A genre: tagged on the track, or on its album when the track has no genre of its own.
  const ids = JSON.stringify(facts.map((f) => f.id));
  const albums = JSON.stringify([...new Set(facts.map((f) => f.albumId).filter(Boolean))]);
  const [own, tagged, taggedAlbums] = await env.DB.batch([
    env.DB.prepare(`SELECT DISTINCT entity_id AS id FROM genre_tag WHERE entity_type = 'recording' AND entity_id IN (SELECT value FROM json_each(?1))`).bind(ids),
    env.DB.prepare(
      `SELECT entity_id AS id FROM genre_tag WHERE entity_type = 'recording' AND genre_id = ?2 AND entity_id IN (SELECT value FROM json_each(?1))`,
    ).bind(ids, scope.genreId),
    env.DB.prepare(
      `SELECT entity_id AS id FROM genre_tag WHERE entity_type = 'release_group' AND genre_id = ?2 AND entity_id IN (SELECT value FROM json_each(?1))`,
    ).bind(albums, scope.genreId),
  ]);
  const hasOwn = new Set((own!.results as { id: string }[]).map((r) => r.id));
  const out = new Set((tagged!.results as { id: string }[]).map((r) => r.id));
  const albumTagged = new Set((taggedAlbums!.results as { id: string }[]).map((r) => r.id));
  for (const f of facts) if (!hasOwn.has(f.id) && f.albumId && albumTagged.has(f.albumId)) out.add(f.id);
  return out;
}

/** The old, direct reading: kept for the test that libraryFacts matches it. */
export async function trackFactsDirect(userId: string): Promise<TrackFact[]> {
  const scope: { artistId?: string; albumId?: string; genreId?: string } = {};
  const { results } = await env.DB.prepare(
    `SELECT s.recording_id AS id, r.title, s.quality_score AS score, ax.rated_at, r.length_ms,
            r.bpm, r.loudness, r.explicit, r.listener_count,
            g.id AS album_id, g.title AS album_title, g.type AS album_type,
            coalesce(g.first_release_date, r.first_release_date) AS released,
            t.position, (SELECT count(*) FROM track t2 WHERE t2.release_id = cn.release_id) AS size,
            (t.recording_id IS NOT NULL) AS on_album,
            (SELECT x.label FROM release x WHERE x.id = cn.release_id) AS label,
            (SELECT json_group_array(json_object('id', a.id, 'name', coalesce(ac.credited_as, a.name), 'role', ac.role, 'label', cr.label, 'family', cr.family,
                                                 'position', ac.position, 'born', CASE WHEN a.kind = 'person' THEN a.begin_date END))
             FROM artist_credit ac JOIN artist a ON a.id = ac.artist_id JOIN credit_role cr ON cr.id = ac.role
             WHERE ac.entity_type = 'recording' AND ac.entity_id = r.id) AS credits,
            (SELECT json_group_array(DISTINCT json_object('id', gn.id, 'name', gn.name))
             FROM genre_tag gt JOIN genre gn ON gn.id = gt.genre_id
             WHERE (gt.entity_type = 'recording' AND gt.entity_id = r.id)
                OR (gt.entity_type = 'release_group' AND gt.entity_id = g.id)) AS genres,
            (SELECT count(*) FROM play p WHERE p.user_id = s.user_id AND p.recording_id = r.id AND p.counted = 1) AS plays,
            coalesce(ax.arrangement, ax.production) AS arrangement, coalesce(ax.sound, ax.production) AS sound,
            ax.songwriting, ax.lyrics, ax.performance, ax.originality, ax.gut_score
     FROM v_recording_own_score s
     JOIN recording r ON r.id = s.recording_id
     LEFT JOIN rating ax ON ax.user_id = s.user_id AND ax.entity_type = 'recording' AND ax.entity_id = r.id
          AND ax.rated_at = (SELECT max(y.rated_at) FROM rating y WHERE y.user_id = s.user_id AND y.entity_type = 'recording' AND y.entity_id = r.id)
     LEFT JOIN v_recording_album ra ON ra.recording_id = r.id
     LEFT JOIN release_group g ON g.id = ra.release_group_id
     LEFT JOIN v_release_group_canonical cn ON cn.release_group_id = g.id
     LEFT JOIN track t ON t.release_id = cn.release_id AND t.recording_id = r.id
     WHERE s.user_id = ?1
       AND (?2 IS NULL OR EXISTS (SELECT 1 FROM artist_credit pc WHERE pc.entity_type = 'recording' AND pc.entity_id = r.id
                                  AND pc.artist_id = ?2 AND pc.role IN ('primary', 'featured')))
       AND (?3 IS NULL OR EXISTS (SELECT 1 FROM track at JOIN release ar ON ar.id = at.release_id
                                  WHERE at.recording_id = r.id AND ar.release_group_id = ?3))
       -- A genre: tagged on the track, or on its album when the track has no genre of its own.
       AND (?4 IS NULL OR EXISTS (SELECT 1 FROM genre_tag gt4 WHERE gt4.genre_id = ?4
                                  AND ((gt4.entity_type = 'recording' AND gt4.entity_id = r.id)
                                    OR (gt4.entity_type = 'release_group' AND gt4.entity_id = g.id
                                        AND NOT EXISTS (SELECT 1 FROM genre_tag own WHERE own.entity_type = 'recording' AND own.entity_id = r.id)))))
     GROUP BY s.recording_id`,
  )
    .bind(userId, scope.artistId ?? null, scope.albumId ?? null, scope.genreId ?? null)
    .all<Row>();
  return results.map(toFact);
}

const parse = <T,>(json: string | null): T[] => {
  try {
    return (JSON.parse(json ?? '[]') as T[]).filter(Boolean);
  } catch {
    return [];
  }
};

function toFact(r: Row): TrackFact {
  return {
    id: r.id,
    title: r.title,
    score: r.score,
    ratedAt: r.rated_at,
    lengthMs: r.length_ms,
    bpm: r.bpm,
    loudness: r.loudness,
    explicit: r.explicit === null || r.explicit === undefined ? null : r.explicit === 1,
    listeners: r.listener_count,
    albumId: r.album_id,
    albumTitle: r.album_title,
    albumType: r.album_type,
    released: r.released,
    position: r.on_album ? r.position : null,
    size: r.on_album ? r.size : null,
    extra: Boolean(r.album_id) && !r.on_album,
    label: r.label,
    credits: parse<Credit>(r.credits),
    genres: parse<{ id: string; name: string }>(r.genres),
    plays: r.plays ?? 0,
    axes: { arrangement: r.arrangement, sound: r.sound, songwriting: r.songwriting, lyrics: r.lyrics, performance: r.performance, originality: r.originality },
    // Only where the considered axes are there too: otherwise the score is the gut.
    gut: r.gut_score !== null && (r.arrangement ?? r.sound ?? r.songwriting ?? r.lyrics ?? r.performance ?? r.originality) !== null ? r.gut_score * 10 : null,
  };
}

/** The parts of a track's facts that are about the track, not anyone's rating of it. */
type TrackPart = Pick<Row, 'title' | 'length_ms' | 'bpm' | 'loudness' | 'explicit' | 'listener_count' | 'album_id' | 'album_title' | 'album_type' | 'released' | 'position' | 'size' | 'on_album' | 'label' | 'credits' | 'genres'>;
/** The parts that are the user's: the rating, its axes, the plays. */
type RatingPart = Pick<Row, 'id' | 'score' | 'rated_at' | 'plays' | 'arrangement' | 'sound' | 'songwriting' | 'lyrics' | 'performance' | 'originality' | 'gut_score'>;

/** The track part for some recordings (as trackFacts works it out). */
async function trackParts(ids: string[]): Promise<Record<string, TrackPart>> {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.title, r.length_ms, r.bpm, r.loudness, r.explicit, r.listener_count,
            g.id AS album_id, g.title AS album_title, g.type AS album_type,
            coalesce(g.first_release_date, r.first_release_date) AS released,
            t.position, (SELECT count(*) FROM track t2 WHERE t2.release_id = cn.release_id) AS size,
            (t.recording_id IS NOT NULL) AS on_album,
            (SELECT x.label FROM release x WHERE x.id = cn.release_id) AS label,
            (SELECT json_group_array(json_object('id', a.id, 'name', coalesce(ac.credited_as, a.name), 'role', ac.role, 'label', cr.label, 'family', cr.family,
                                                 'position', ac.position, 'born', CASE WHEN a.kind = 'person' THEN a.begin_date END))
             FROM artist_credit ac JOIN artist a ON a.id = ac.artist_id JOIN credit_role cr ON cr.id = ac.role
             WHERE ac.entity_type = 'recording' AND ac.entity_id = r.id) AS credits,
            (SELECT json_group_array(DISTINCT json_object('id', gn.id, 'name', gn.name))
             FROM genre_tag gt JOIN genre gn ON gn.id = gt.genre_id
             WHERE (gt.entity_type = 'recording' AND gt.entity_id = r.id)
                OR (gt.entity_type = 'release_group' AND gt.entity_id = g.id)) AS genres
     FROM recording r
     LEFT JOIN v_recording_album ra ON ra.recording_id = r.id
     LEFT JOIN release_group g ON g.id = ra.release_group_id
     LEFT JOIN v_release_group_canonical cn ON cn.release_group_id = g.id
     LEFT JOIN track t ON t.release_id = cn.release_id AND t.recording_id = r.id
     WHERE r.id IN (SELECT value FROM json_each(?1))
     GROUP BY r.id`,
  )
    .bind(JSON.stringify(ids))
    .all<TrackPart & { id: string }>();
  return Object.fromEntries(results.map(({ id, ...part }) => [id, part]));
}

/**
 * Every rated track's facts, for the home page, Insights and year pages.
 * The facts about each track (album, credits, genres) are kept per library
 * state and grown a track at a time (byLibraryMap), so a new rating works
 * out only its own track; the ratings and plays are read fresh, which is
 * cheap. Worked out whole after every rating, this was 25,000 rows with
 * 110 rated tracks and grew with every one.
 */
export async function libraryFacts(userId: string): Promise<TrackFact[]> {
  // The whole answer is kept too, until the next rating (byScores: an
  // import elsewhere changes nothing here); then only the ratings are read
  // again, and the one new track's facts.
  return byScores('facts:v7', userId, () => gatherFacts(userId));
}

async function gatherFacts(userId: string): Promise<TrackFact[]> {
  const { results: rated } = await env.DB.prepare(
    `SELECT s.recording_id AS id, s.quality_score AS score, ax.rated_at,
            coalesce(ax.arrangement, ax.production) AS arrangement, coalesce(ax.sound, ax.production) AS sound,
            ax.songwriting, ax.lyrics, ax.performance, ax.originality, ax.gut_score
     FROM v_recording_own_score s
     LEFT JOIN rating ax ON ax.user_id = s.user_id AND ax.entity_type = 'recording' AND ax.entity_id = s.recording_id
          AND ax.rated_at = (SELECT max(y.rated_at) FROM rating y WHERE y.user_id = s.user_id AND y.entity_type = 'recording' AND y.entity_id = s.recording_id)
     WHERE s.user_id = ?1
     GROUP BY s.recording_id`,
  )
    .bind(userId)
    .all<Omit<RatingPart, 'plays'>>();
  const ids = rated.map((r) => r.id);
  // A track's album, credits and genres, kept for the day and grown a track
  // at a time; so are its plays, which move with listening, not with
  // ratings: counted afresh after every rating they were 25,000 of the
  // 32,000 rows this read (Now playing rebuilds it after each one).
  const [parts, plays] = await Promise.all([
    byDayMap('track-parts:v3', ids, trackParts),
    byDayMap(`track-plays:v1:${userId}`, ids, (missing) => playCounts(userId, missing)),
  ]);
  return rated.flatMap((r) => {
    const part = parts[r.id];
    return part ? [toFact({ ...part, ...r, plays: plays[r.id] ?? 0 })] : [];
  });
}

/** Counted plays of each of these songs. */
async function playCounts(userId: string, ids: string[]): Promise<Record<string, number>> {
  const { results } = await env.DB.prepare(
    `SELECT recording_id AS id, count(*) AS n FROM play
     WHERE user_id = ?1 AND counted = 1 AND recording_id IN (SELECT value FROM json_each(?2))
     GROUP BY recording_id`,
  )
    .bind(userId, JSON.stringify(ids))
    .all<{ id: string; n: number }>();
  // Songs never played are kept as 0, so they are not asked about again today.
  return Object.fromEntries([...ids.map((id) => [id, 0] as const), ...results.map((r) => [r.id, r.n] as const)]);
}

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

export const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);

export function variance(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1);
}

export const sd = (xs: number[]) => Math.sqrt(variance(xs));

/** Pearson's r, or null when either side does not vary. */
export function pearson(xs: number[], ys: number[]): number | null {
  const n = xs.length;
  if (n < 3) return null;
  const mx = mean(xs);
  const my = mean(ys);
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) ** 2;
    syy += (ys[i]! - my) ** 2;
  }
  return sxx === 0 || syy === 0 ? null : sxy / Math.sqrt(sxx * syy);
}

/**
 * How clearly a group differs from the rest: Welch's t. Each side's
 * variance has a floor, so three identical 100s don't read as certainty.
 */
export function separation(group: number[], rest: number[]): { diff: number; t: number; df: number } {
  const floor = 9;
  const diff = mean(group) - mean(rest);
  const se = Math.sqrt(Math.max(variance(group), floor) / group.length + Math.max(variance(rest), floor) / rest.length);
  // The smaller side's degrees of freedom: cautious, as Welch's are at least this.
  return { diff, t: diff / se, df: Math.max(1, Math.min(group.length, rest.length) - 1) };
}

/** erfc(x), to about 1e-7 (Numerical Recipes' Chebyshev fit). */
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + z / 2);
  const r =
    t *
    Math.exp(
      -z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? r : 2 - r;
}

/**
 * Two-sided p-value for a t statistic. Wallace's approximation turns t
 * with df degrees of freedom into a normal z, so small groups get the
 * heavier tails they should.
 */
export function pValue(t: number, df: number): number {
  const z = df === Infinity ? Math.abs(t) : (Math.abs(t) * (1 - 1 / (4 * df))) / Math.sqrt(1 + (t * t) / (2 * df));
  return Math.min(1, erfc(z / Math.SQRT2));
}

/**
 * Benjamini–Hochberg: of tests with these p-values, out of `tests` run in
 * all, which to keep so that about q of what is kept is chance. Thousands of
 * groups are tested on a big library; without this, dozens of "patterns"
 * would be noise.
 */
export function discoveries(ps: number[], tests: number, q = 0.1): boolean[] {
  const order = ps.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  let cut = -1;
  order.forEach(({ p }, k) => {
    if (p <= ((k + 1) / Math.max(tests, ps.length)) * q) cut = k;
  });
  const keep = ps.map(() => false);
  for (let k = 0; k <= cut; k++) keep[order[k]!.i] = true;
  return keep;
}

/** Counts every test run, so the correction knows how many chances there were. */
interface Tally {
  tests: number;
}

/** A correlation's t, so trends and group differences rank on one scale. */
export const correlationT = (r: number, n: number) => (Math.abs(r) >= 0.999 ? 10 : r * Math.sqrt((n - 2) / (1 - r * r)));

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

export type Tone = 'up' | 'down' | 'neutral';

export interface Finding {
  /** Stable, so a page can link or remember one. */
  key: string;
  /** Kinds are spread across the results: never a page of producers only. */
  kind: string;
  headline: string;
  detail: string;
  strength: number;
  tracks: number;
  tone: Tone;
  href?: string;
  /** For a group that scores high: a playlist of it, on the query page. */
  playlist?: string;
  /** The test's p-value, where there was one; judged against all tests run. */
  p?: number;
  /**
   * 'clear' survives the correction for every test run; 'hunch' would pass
   * on its own but not among so many, and may firm up or fade with more
   * ratings. Findings without a test are 'clear'.
   */
  confidence?: 'clear' | 'hunch';
  /**
   * A score to lead with, drawn large (Findings.astro): the group's average
   * or the song's score. With it, `delta` is how far that sits from the rest
   * and `lead` names what it is about in a few words, the headline's
   * sentence kept for reading aloud.
   */
  figure?: number;
  delta?: number;
  lead?: string;
  /** What sort of finding, in a couple of words, over it; by kind when not given. */
  label?: string;
}

const round = (x: number) => Math.round(x);
const points = (d: number) => `${Math.abs(round(d))} ${Math.abs(round(d)) === 1 ? 'point' : 'points'}`;
const tracksWord = (n: number) => `${n} ${n === 1 ? 'track' : 'tracks'}`;
const above = (d: number) => (d >= 0 ? 'above' : 'below');
const yearOf = (date: string | null) => (date && /^\d{4}/.test(date) ? Number(date.slice(0, 4)) : null);

/** What a credit means in a sentence: "produced", "wrote", "mixed". */
function verb(role: string, label: string): string {
  const verbs: Record<string, string> = {
    producer: 'produced',
    co_producer: 'co-produced',
    additional_producer: 'had a hand in producing',
    executive_producer: 'executive produced',
    vocal_producer: 'vocal produced',
    writer: 'wrote',
    composer: 'composed',
    lyricist: 'wrote the words to',
    mixer: 'mixed',
    mastering_engineer: 'mastered',
    recording_engineer: 'recorded',
    engineer: 'engineered',
    arranger: 'arranged',
    programming: 'programmed',
    remixer: 'remixed',
  };
  return verbs[role] ?? `played ${label.toLowerCase()} on`;
}

interface Group {
  kind: string;
  key: string;
  ids: Set<string>;
  scores: number[];
  /** Sentence pieces: the subject ("Tracks Pete Rango produced") and a link. */
  subject: string;
  href?: string;
  /** The same group as a playlist filter, where the query language can say it. */
  where?: Where;
}

/** The query field a credit role is searchable by, if any. */
const CREDIT_FIELD: Record<string, string> = {
  producer: 'producer',
  writer: 'writer',
  mixer: 'engineer',
  engineer: 'engineer',
  remixer: 'remixer',
  performer: 'performer',
};

/** A playlist of a group's best, as a link to the query page. */
export const playlistOf = (where: Where) =>
  `/query?d=${encodeDefinition({ entity: 'recording', where, sort: [{ field: 'personal_score', dir: 'desc' }], collapse_by_work: true, limit: 50 })}`;

interface Options {
  /** One artist's page: the artist is a given, so groups by artist are left out. */
  artistId?: string;
  /** One album's page: groups by album, label, year and type say nothing there. */
  albumId?: string;
  /** One genre's page: every track has the genre, so genre groups say nothing. */
  genreId?: string;
  /** Smallest group worth a sentence. */
  minGroup?: number;
  /** Include hunches after the clear findings (default true). */
  hunches?: boolean;
  limit?: number;
}

/** Every group the facts form, keyed so the same group from two routes is counted once. */
function groupsOf(facts: TrackFact[], opts: Options): Group[] {
  const groups = new Map<string, Group>();
  const add = (kind: string, key: string, fact: TrackFact, subject: string, href?: string, where?: Where) => {
    const id = `${kind}:${key}`;
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { kind, key, ids: new Set(), scores: [], subject, href, where }));
    if (g.ids.has(fact.id)) return;
    g.ids.add(fact.id);
    g.scores.push(fact.score);
  };

  for (const f of facts) {
    const primary = f.credits.filter((c) => c.role === 'primary');
    for (const c of f.credits) {
      if (c.role === 'primary') {
        if (!opts.artistId) add('artist', c.id, f, `${c.name}’s tracks`, `/artist/${c.id}`, { field: 'artist', op: 'eq', value: c.name });
      } else if (c.role === 'featured') {
        if (c.id !== opts.artistId) add('guest', c.id, f, `Tracks featuring ${c.name}`, `/artist/${c.id}`, { field: 'featured', op: 'eq', value: c.name });
      } else if (c.family !== 'artist') {
        // Someone credited for their part: grouped by person and part.
        const self = primary.some((p) => p.id === c.id);
        const name = self && opts.artistId === c.id ? 'they' : c.name;
        const field = CREDIT_FIELD[c.role];
        add(`credit:${c.family}`, `${c.id}:${c.role}`, f, `Tracks ${name} ${verb(c.role, c.label)}`, `/artist/${c.id}/as/${c.role}`, field ? { field, op: 'eq', value: c.name } : undefined);
      }
    }
    for (const g of f.genres) if (g.id !== opts.genreId) add('genre', g.id, f, `Your ${g.name}`, `/genre/${g.id}`, { field: 'genre', op: 'eq', value: g.name });
    // On one album's page these are the same for every track.
    const whole = !opts.albumId;
    if (whole && f.label) add('label', f.label.toLowerCase(), f, `Releases on ${f.label}`);
    const year = yearOf(f.released);
    if (whole && year) {
      if (opts.artistId) add('year', String(year), f, `Their ${year} tracks`);
      else {
        const decade = Math.floor(year / 10) * 10;
        add('decade', String(decade), f, `Music from the ${decade}s`, undefined, { field: 'first_release_date', op: 'between', value: [`${decade}-01-01`, `${decade + 9}-12-31`] });
      }
    }
    if (opts.artistId && f.albumId) add('album', f.albumId, f, f.albumTitle ?? 'One album', `/album/${f.albumId}`);
    if (whole && f.albumType) {
      const type: Record<string, string> = { album: 'Album tracks', ep: 'EP tracks', single: 'Singles', mixtape: 'Mixtape tracks', live: 'Live recordings', compilation: 'Compilation tracks', soundtrack: 'Soundtrack songs' };
      add('type', f.albumType, f, type[f.albumType] ?? f.albumType);
    }
    if (f.extra) add('place', 'extra', f, 'Bonus tracks from deluxe editions');
    if (f.position && f.size && f.size >= 4) {
      if (f.position === 1) add('place', 'opener', f, 'Openers');
      else if (f.position === f.size) add('place', 'closer', f, 'Closers');
      else if (f.position === 2) add('place', 'second', f, 'Second tracks');
    }
    if (f.credits.some((c) => c.role === 'featured') || primary.length > 1) add('company', 'guest', f, 'Songs with a guest');
    if (f.lengthMs) {
      const m = f.lengthMs / 60000;
      const band = m < 2 ? 'under 2 minutes' : m < 3 ? '2 to 3 minutes' : m >= 6 ? 'over 6 minutes' : null;
      const where: Where | undefined =
        m < 2 ? { field: 'length_seconds', op: 'lt', value: 120 } : m < 3 ? { field: 'length_seconds', op: 'between', value: [120, 180] } : m >= 6 ? { field: 'length_seconds', op: 'gte', value: 360 } : undefined;
      if (band) add('length', band, f, `Songs ${band}`, undefined, where);
    }
    if (f.bpm) {
      if (f.bpm < 90) add('tempo', 'slow', f, 'Slow songs (under 90 BPM)', undefined, { field: 'bpm', op: 'lt', value: 90 });
      else if (f.bpm >= 140) add('tempo', 'fast', f, 'Fast songs (140 BPM and up)', undefined, { field: 'bpm', op: 'gte', value: 140 });
    }
    if (f.explicit === true) add('explicit', 'yes', f, 'Explicit songs', undefined, { field: 'explicit', op: 'eq', value: 'yes' });
    if (f.listeners !== null) {
      if (f.listeners < 1000) add('reach', 'few', f, 'Songs fewer than 1,000 people listen to on ListenBrainz', undefined, { field: 'listeners', op: 'lt', value: 1000 });
      else if (f.listeners >= 50000) add('reach', 'many', f, 'Songs 50,000 or more people listen to on ListenBrainz', undefined, { field: 'listeners', op: 'gte', value: 50000 });
    }
    const writers = new Set(f.credits.filter((c) => ['writer', 'composer', 'lyricist'].includes(c.role)).map((c) => c.id));
    if (writers.size >= 5) add('writers', 'many', f, 'Songs with five or more writers');
    else if (writers.size === 1) add('writers', 'one', f, 'Songs with a single writer');
    if (f.ratedAt) {
      const d = new Date(f.ratedAt);
      const day = d.toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'Europe/Dublin' });
      add('habit:day', day, f, `Tracks you rate on ${day}s`);
      const hour = Number(d.toLocaleString('en-GB', { hour: 'numeric', hour12: false, timeZone: 'Europe/Dublin' }));
      if (hour >= 23 || hour < 5) add('habit:hour', 'late', f, 'Tracks you rate after 11 at night');
      else if (hour < 11) add('habit:hour', 'morning', f, 'Tracks you rate in the morning');
    }
    if (f.plays >= 20) add('plays', 'many', f, 'Songs you’ve played 20 times or more');
    // How the title is written: a stylistic choice that may say something.
    const letters = f.title.replace(/[^\p{L}]/gu, '');
    if (letters.length >= 3 && letters === letters.toUpperCase() && letters !== letters.toLowerCase()) add('title', 'caps', f, 'Songs titled in capitals');
    else if (letters.length >= 3 && letters === letters.toLowerCase() && letters !== letters.toUpperCase()) add('title', 'lower', f, 'Songs titled all in lower case');
    const words = f.title.replace(/\(.*?\)|\[.*?\]/g, '').trim().split(/\s+/).filter(Boolean).length;
    if (words === 1) add('title', 'one-word', f, 'One-word titles');
    else if (words >= 5) add('title', 'long', f, 'Titles of five words or more');
  }
  return [...groups.values()];
}

/**
 * The group's tracks less its biggest album's (Cillian, 15 Dec): Tomas
 * Moreno's additional engineering "averaging 97" was all on Ants From Up
 * There, his favourite album, so it said he loves that album, the long way
 * round. A group about someone or something other than an album has to hold
 * without the album most of it comes from. Null when it needs no such proof
 * (an album group, or one album's page, where every track shares it).
 */
function withoutBiggestAlbum(ids: Set<string>, byId: Map<string, TrackFact>, kind: string, opts: Options): string[] | null {
  if (kind === 'album' || opts.albumId) return null;
  const count = new Map<string, number>();
  for (const id of ids) {
    const album = byId.get(id)?.albumId;
    if (album) count.set(album, (count.get(album) ?? 0) + 1);
  }
  let biggest: string | null = null;
  for (const [album, n] of count) if (!biggest || n > count.get(biggest)!) biggest = album;
  return [...ids].filter((id) => byId.get(id)?.albumId !== biggest);
}

/** How a group's tracks compare with all the others, as a finding when they clearly differ. */
function groupFindings(facts: TrackFact[], opts: Options, tally: Tally): Finding[] {
  const min = opts.minGroup ?? (facts.length > 60 ? 4 : 3);
  const all = facts.map((f) => f.score);
  const byId = new Map(facts.map((f) => [f.id, f]));
  const out: Finding[] = [];
  const groups = groupsOf(facts, opts).filter((g) => g.scores.length >= min && facts.length - g.scores.length >= min);
  // A credit that covers the same tracks as an artist group says nothing new.
  const artistSets = groups.filter((g) => g.kind === 'artist').map((g) => g.ids);
  const same = (a: Set<string>, b: Set<string>) => {
    let shared = 0;
    for (const id of a) if (b.has(id)) shared++;
    return shared / Math.max(a.size, b.size) >= 0.9;
  };
  for (const g of groups) {
    if (g.kind.startsWith('credit:') && artistSets.some((s) => same(s, g.ids))) continue;
    const rest = facts.filter((f) => !g.ids.has(f.id)).map((f) => f.score);
    const { diff, t, df } = separation(g.scores, rest);
    tally.tests++;
    if (Math.abs(diff) < 3 || Math.abs(t) < 1.5) continue;
    // Still true beyond its biggest album, or it is only that album talking.
    const beyond = withoutBiggestAlbum(g.ids, byId, g.kind, opts);
    if (beyond) {
      if (beyond.length < min) continue;
      const again = separation(beyond.map((id) => byId.get(id)!.score), rest);
      if (Math.sign(again.diff) !== Math.sign(diff) || Math.abs(again.diff) < 3 || Math.abs(again.t) < 1.5) continue;
    }
    const m = mean(g.scores);
    out.push({
      p: pValue(t, df),
      key: `${g.kind}:${g.key}`,
      kind: g.kind.split(':')[0]!,
      headline: `${g.subject} average ${round(m)}, ${points(diff)} ${above(diff)} the rest`,
      detail: `${tracksWord(g.scores.length)}, against ${round(mean(rest))} for the other ${rest.length}.`,
      strength: Math.abs(t),
      tracks: g.scores.length,
      tone: diff > 0 ? 'up' : 'down',
      href: g.href,
      figure: round(m),
      delta: round(diff),
      lead: g.subject,
      label: diff > 0 ? 'Above the rest' : 'Below the rest',
      // Only worth a playlist when it is the good end.
      playlist: diff > 0 && g.where ? playlistOf(g.where) : undefined,
    });
  }
  void all;
  return out;
}

interface Measure {
  key: string;
  value: (f: TrackFact) => number | null;
  rises: string;
  falls: string;
  min?: number;
}

/** Numbers that might move with the score. */
function measures(facts: TrackFact[], opts: Options): Measure[] {
  const order = new Map(
    facts
      .filter((f) => f.ratedAt)
      .sort((a, b) => a.ratedAt!.localeCompare(b.ratedAt!))
      .map((f, i) => [f.id, i]),
  );
  const leadAge = (f: TrackFact) => {
    const lead = f.credits.find((c) => c.role === 'primary' && c.position <= 1 && c.born);
    const year = yearOf(f.released);
    const born = yearOf(lead?.born ?? null);
    return year && born && year - born >= 10 && year - born <= 90 ? year - born : null;
  };
  return [
    { key: 'length', value: (f) => (f.lengthMs ? f.lengthMs / 60000 : null), rises: 'The longer the song, the higher you rate it', falls: 'The shorter the song, the higher you rate it' },
    { key: 'tempo', value: (f) => f.bpm, rises: 'The faster the song, the higher you rate it', falls: 'The slower the song, the higher you rate it' },
    // On a log scale: the step from 100 listeners to 1,000 is as big as from 10,000 to 100,000.
    { key: 'reach', value: (f) => (f.listeners ? Math.log10(f.listeners) : null), rises: 'The more people listen to a song, the higher you rate it', falls: 'You rate lesser-known songs higher' },
    // Gain is how far a player turns it down: more negative is louder, so it is turned round.
    { key: 'loudness', value: (f) => (f.loudness === null ? null : -f.loudness), rises: 'The louder the master, the higher you rate it', falls: 'The quieter the master, the higher you rate it' },
    {
      key: 'year',
      value: (f) => yearOf(f.released),
      rises: opts.artistId ? 'They’ve got better with time: newer tracks score higher' : 'You rate newer music higher',
      falls: opts.artistId ? 'Their early work is their best: older tracks score higher' : 'You rate older music higher',
    },
    { key: 'age', value: leadAge, rises: 'Artists score higher the older they were when they made it', falls: 'Artists score higher the younger they were when they made it' },
    {
      key: 'place',
      value: (f) => (f.position && f.size && f.size >= 4 ? (f.position - 1) / (f.size - 1) : null),
      rises: 'Albums get better as they go: later tracks score higher',
      falls: 'Albums front-load: earlier tracks score higher',
    },
    {
      key: 'credits',
      value: (f) => f.credits.filter((c) => c.family !== 'artist').length || null,
      rises: 'The more people credited on a song, the higher you rate it',
      falls: 'The fewer people credited on a song, the higher you rate it',
    },
    { key: 'plays', value: (f) => (f.plays ? Math.log1p(f.plays) : null), rises: 'What you play most, you rate highest', falls: 'You rate highest what you play least', min: 15 },
    {
      key: 'fresh',
      // Days from release to rating, on a log scale: a week and a month differ more than year nine and ten.
      value: (f) => {
        if (!f.ratedAt || !f.released || !/^\d{4}-\d{2}-\d{2}/.test(f.released)) return null;
        const days = (Date.parse(f.ratedAt) - Date.parse(f.released.slice(0, 10))) / 86_400_000;
        return days >= 0 ? Math.log1p(days) : null;
      },
      rises: 'The longer after release you get to something, the higher you rate it',
      falls: 'You rate music highest when you hear it new',
    },
    { key: 'size', value: (f) => f.size, rises: 'Longer albums get higher scores from you', falls: 'Shorter albums get higher scores from you' },
    {
      key: 'drift',
      value: (f) => order.get(f.id) ?? null,
      rises: opts.artistId ? 'You’ve warmed to them: later ratings run higher' : 'You’ve got more generous: recent ratings run higher',
      falls: opts.artistId ? 'You’ve cooled on them: later ratings run lower' : 'You’ve got stricter: recent ratings run lower',
      min: 20,
    },
  ];
}

function trendFindings(facts: TrackFact[], opts: Options, tally: Tally): Finding[] {
  const out: Finding[] = [];
  for (const m of measures(facts, opts)) {
    const pairs = facts.map((f) => [m.value(f), f.score] as const).filter((p): p is readonly [number, number] => p[0] !== null);
    if (pairs.length < (m.min ?? 12)) continue;
    const r = pearson(
      pairs.map((p) => p[0]),
      pairs.map((p) => p[1]),
    );
    if (r === null) continue;
    tally.tests++;
    if (Math.abs(r) < 0.2) continue;
    const t = correlationT(r, pairs.length);
    out.push({
      p: pValue(t, pairs.length - 2),
      key: `trend:${m.key}`,
      kind: 'trend',
      headline: r > 0 ? m.rises : m.falls,
      detail: `${Math.abs(r) >= 0.5 ? 'A strong' : Math.abs(r) >= 0.3 ? 'A clear' : 'A slight'} pattern across ${tracksWord(pairs.length)} (r = ${r.toFixed(2)}).`,
      strength: Math.abs(t),
      tracks: pairs.length,
      tone: 'neutral',
    });
  }
  return out;
}

/** Which axis decides a score, and which one you are hardest on. */
function axisFindings(facts: TrackFact[]): Finding[] {
  // Originality (0045) joins once enough ratings have it: until then, requiring
  // it would leave out every track rated before it existed.
  const five = ['arrangement', 'sound', 'songwriting', 'lyrics', 'performance'] as const;
  const withFive = facts.filter((f) => five.every((n) => f.axes[n] !== null));
  const withSix = withFive.filter((f) => f.axes.originality !== null);
  const names: readonly (keyof TrackFact['axes'])[] = withSix.length >= Math.max(8, withFive.length / 2) ? [...five, 'originality'] : five;
  const detailed = names.length === 6 ? withSix : withFive;
  if (detailed.length < 8) return [];
  const out: Finding[] = [];
  // The axis that moves most with the others' total: the one that decides.
  const decides = names
    .map((n) => {
      const others = detailed.map((f) => names.filter((o) => o !== n).reduce((a, o) => a + f.axes[o]!, 0));
      return { n, r: pearson(detailed.map((f) => f.axes[n]!), others) ?? 0, avg: mean(detailed.map((f) => f.axes[n]! * 10)) };
    })
    .sort((a, b) => a.r - b.r);
  const loner = decides[0]!;
  if (loner.r < 0.4) {
    out.push({
      key: 'axes:independent',
      kind: 'axes',
      headline: `${loner.n[0]!.toUpperCase()}${loner.n.slice(1)} is its own thing for you`,
      detail: `It barely moves with your other axes (r = ${loner.r.toFixed(2)}): a song can be great or poor on ${loner.n} whatever else it does.`,
      strength: 2 + (0.4 - loner.r) * 5,
      tracks: detailed.length,
      tone: 'neutral',
    });
  }
  const byAvg = [...decides].sort((a, b) => a.avg - b.avg);
  const low = byAvg[0]!;
  const high = byAvg.at(-1)!;
  if (high.avg - low.avg >= 4) {
    const gaps = detailed.map((f) => (f.axes[high.n]! - f.axes[low.n]!) * 10);
    const t = mean(gaps) / (Math.max(sd(gaps), 3) / Math.sqrt(gaps.length));
    out.push({
      key: 'axes:gap',
      kind: 'axes',
      headline: `You’re hardest on ${low.n}`,
      detail: `${low.n[0]!.toUpperCase()}${low.n.slice(1)} averages ${round(low.avg)}, ${points(high.avg - low.avg)} under ${high.n} at ${round(high.avg)}, across ${tracksWord(detailed.length)}.`,
      strength: Math.abs(t),
      tracks: detailed.length,
      tone: 'neutral',
    });
  }
  return out;
}

/**
 * Where the first instinct and the considered rating part ways: groups
 * whose gut scores run further above (or below) the considered score than
 * usual. The usual gap is calibration and already allowed for; this finds
 * who or what it is biased about.
 */
function gutFindings(facts: TrackFact[], opts: Options, tally: Tally): Finding[] {
  const both = facts.filter((f) => f.gut !== null);
  if (both.length < 10) return [];
  const gap = new Map(both.map((f) => [f.id, f.gut! - f.score]));
  const byId = new Map(both.map((f) => [f.id, f]));
  const out: Finding[] = [];
  for (const g of groupsOf(both, opts)) {
    if (!['artist', 'genre', 'credit:production', 'decade', 'type'].includes(g.kind) || g.ids.size < 4 || both.length - g.ids.size < 4) continue;
    const inside = [...g.ids].map((id) => gap.get(id)!);
    const outside = both.filter((f) => !g.ids.has(f.id)).map((f) => gap.get(f.id)!);
    const { diff, t, df } = separation(inside, outside);
    tally.tests++;
    if (Math.abs(diff) < 4 || Math.abs(t) < 1.5) continue;
    const beyond = withoutBiggestAlbum(g.ids, byId, g.kind, opts);
    if (beyond) {
      if (beyond.length < 4) continue;
      const again = separation(beyond.map((id) => gap.get(id)!), outside);
      if (Math.sign(again.diff) !== Math.sign(diff) || Math.abs(again.diff) < 4 || Math.abs(again.t) < 1.5) continue;
    }
    out.push({
      p: pValue(t, df),
      key: `gut:${g.kind}:${g.key}`,
      kind: 'gut',
      headline: `Your gut ${diff > 0 ? 'overrates' : 'underrates'} ${g.subject.replace(/^Tracks |^Your /, '').replace(/’s tracks$/, '')}`,
      detail: `First instincts run ${points(diff)} ${diff > 0 ? 'higher' : 'lower'} than your considered scores there, compared with everything else (${tracksWord(inside.length)}).`,
      strength: Math.abs(t),
      tracks: inside.length,
      tone: 'neutral',
      href: g.href,
    });
  }
  return out;
}

/** The track that doesn't fit its album: far below or above the rest of it. */
function oddOnes(facts: TrackFact[], tally: Tally, opts: Options = {}): Finding[] {
  const byAlbum = new Map<string, TrackFact[]>();
  // On an album's page, against every song on it: a song's home album
  // (f.albumId) is where it first appeared, so on a compilation like Bobby
  // Tarantino vs. Young Sinatra each was measured against the few from its
  // own first album, and one 82 "towered" over an album holding a 98.
  const home = (f: TrackFact) => (opts.albumId && !(f.albumId === opts.albumId && f.extra) ? opts.albumId : f.extra ? null : f.albumId);
  for (const f of facts) {
    const album = home(f);
    if (album) byAlbum.set(album, [...(byAlbum.get(album) ?? []), f]);
  }
  const out: Finding[] = [];
  for (const tracks of byAlbum.values()) {
    if (tracks.length < 5) continue;
    for (const f of tracks) {
      const rest = tracks.filter((x) => x !== f).map((x) => x.score);
      const diff = f.score - mean(rest);
      const spread = Math.max(sd(rest), 3);
      const z = diff / spread;
      tally.tests++;
      if (Math.abs(diff) < 10 || Math.abs(z) < 2) continue;
      out.push({
        // How far one track sits from the rest of a small sample: t-like, with the rest's df.
        p: pValue(z / Math.sqrt(1 + 1 / rest.length), rest.length - 1),
        key: `odd:${f.id}`,
        kind: 'odd',
        headline:
          // On the album's own page, its name goes without saying.
          diff < 0
            ? `“${f.title}” is the one you’d skip${opts.albumId ? '' : ` on ${f.albumTitle}`}`
            : `“${f.title}” towers over the rest${opts.albumId ? ' of the album' : ` of ${f.albumTitle}`}`,
        detail: `${round(f.score)}, against ${round(mean(rest))} for the other ${rest.length} tracks.`,
        strength: Math.min(Math.abs(z), 6),
        tracks: tracks.length,
        tone: diff > 0 ? 'up' : 'down',
        href: `/track/${f.id}`,
        figure: round(f.score),
        delta: round(diff),
      });
    }
  }
  return out;
}

/** Library-wide only: who never misses, and who splits you. */
function consistency(facts: TrackFact[]): Finding[] {
  const byArtist = new Map<string, { name: string; scores: number[] }>();
  for (const f of facts)
    for (const c of f.credits.filter((x) => x.role === 'primary')) {
      const a = byArtist.get(c.id) ?? { name: c.name, scores: [] };
      a.scores.push(f.score);
      byArtist.set(c.id, a);
    }
  const ranked = [...byArtist.entries()].filter(([, a]) => a.scores.length >= 6).map(([id, a]) => ({ id, ...a, spread: sd(a.scores) }));
  if (ranked.length < 3) return [];
  ranked.sort((a, b) => a.spread - b.spread);
  const steady = ranked[0]!;
  const split = ranked.at(-1)!;
  const typical = mean(ranked.map((r) => r.spread));
  const out: Finding[] = [];
  if (steady.spread < typical * 0.6) {
    const lo = Math.min(...steady.scores);
    out.push({
      key: `steady:${steady.id}`,
      kind: 'consistency',
      headline: `${steady.name} never misses`,
      detail: `Across ${tracksWord(steady.scores.length)} nothing scores below ${round(lo)}; the most even of anyone you’ve rated.`,
      strength: 2 + (typical / Math.max(steady.spread, 1)) * 0.5,
      tracks: steady.scores.length,
      tone: 'up',
      href: `/artist/${steady.id}`,
    });
  }
  if (split.spread > typical * 1.5) {
    out.push({
      key: `split:${split.id}`,
      kind: 'consistency',
      headline: `${split.name} splits you`,
      detail: `From ${round(Math.min(...split.scores))} to ${round(Math.max(...split.scores))} across ${tracksWord(split.scores.length)}: the widest spread of anyone you’ve rated.`,
      strength: 2 + (split.spread / Math.max(typical, 1)) * 0.5,
      tracks: split.scores.length,
      tone: 'neutral',
      href: `/artist/${split.id}`,
    });
  }
  return out;
}

/**
 * The strongest findings, at most two of a kind until the others run out,
 * so a library heavy on one producer still gets a varied page.
 */
export function discover(facts: TrackFact[], opts: Options = {}): Finding[] {
  if (facts.length < 6) return [];
  const tally: Tally = { tests: 0 };
  const tested = [...groupFindings(facts, opts, tally), ...trendFindings(facts, opts, tally), ...gutFindings(facts, opts, tally), ...oddOnes(facts, tally, opts)];
  // Of everything tested, only what survives the false-discovery correction.
  const keep = discoveries(
    tested.map((f) => f.p!),
    tally.tests,
  );
  const clear = [...tested.filter((_, i) => keep[i]), ...axisFindings(facts), ...(opts.artistId ? [] : consistency(facts))]
    .map((f) => ({ ...f, confidence: 'clear' as const }))
    .sort((a, b) => b.strength - a.strength);
  const hunches = opts.hunches === false ? [] : tested
    .filter((f, i) => !keep[i] && f.p! < 0.05)
    .map((f) => ({ ...f, confidence: 'hunch' as const }))
    .sort((a, b) => a.p! - b.p!);
  const limit = opts.limit ?? 12;
  const picked: Finding[] = [];
  const perKind = new Map<string, number>();
  // Clear findings first, two of a kind before a third; hunches after.
  for (const tier of [clear, hunches]) {
    for (const f of tier) {
      if (picked.length >= limit) break;
      if ((perKind.get(f.kind) ?? 0) >= 2) continue;
      picked.push(f);
      perKind.set(f.kind, (perKind.get(f.kind) ?? 0) + 1);
    }
    for (const f of tier) {
      if (picked.length >= limit) break;
      if (!picked.includes(f)) picked.push(f);
    }
  }
  return picked;
}

// ---------------------------------------------------------------------------
// One artist, at a glance
// ---------------------------------------------------------------------------

export interface ArtistBreakdown {
  rated: number;
  average: number;
  median: number;
  /** The top and bottom tracks, and how many others share each score. */
  best: { id: string; title: string; score: number; level: number };
  worst: { id: string; title: string; score: number; level: number };
  /** Standard deviation of their track scores, and how that compares. */
  spread: number;
  steadiness: 'steady' | 'typical' | 'uneven';
  /** Their average against the whole library's. */
  versusLibrary: number;
  /** Among artists with at least three rated tracks: 1 is the best. */
  rank: { position: number; of: number } | null;
  /** `tracks` rated, `of` on its standard edition. */
  albums: { id: string; title: string; average: number; tracks: number; of: number | null }[];
  findings: Finding[];
  /** The whole library's average, for marking beside theirs. */
  libraryAverage: number;
  /** Every rated song's score and title, for the strip of them all (ScoreSpread). */
  songs: { title: string; score: number }[];
}

/** The whole library's average, artists ranked by average, and how spread an artist's scores usually are. */
async function libraryRanks(userId: string): Promise<{ libraryAverage: number; ranking: { artist_id: string; average: number; n: number }[]; typicalSpread: number }> {
  const [library, ranks] = await env.DB.batch([
    env.DB.prepare('SELECT avg(quality_score) AS average, count(*) AS n FROM v_recording_own_score WHERE user_id = ?').bind(userId),
    env.DB.prepare(
      `SELECT c.artist_id, avg(s.quality_score) AS average, count(*) AS n
       FROM v_recording_own_score s JOIN artist_credit c ON c.entity_type = 'recording' AND c.entity_id = s.recording_id AND c.role = 'primary'
       WHERE s.user_id = ? GROUP BY c.artist_id HAVING count(*) >= 3 ORDER BY average DESC`,
    ).bind(userId),
  ]);
  const libraryAverage = (library!.results[0] as { average: number } | undefined)?.average ?? 0;
  // Ranked as /artists ranks them: each average as sure as its ratings (artist-rank.ts).
  const ranking = (ranks!.results as { artist_id: string; average: number; n: number }[]).sort(
    (a, b) => artistRank(b.average, b.n, libraryAverage) - artistRank(a.average, a.n, libraryAverage),
  );
  const spreads = await env.DB.prepare(
    `SELECT c.artist_id, s.quality_score AS score
     FROM v_recording_own_score s JOIN artist_credit c ON c.entity_type = 'recording' AND c.entity_id = s.recording_id AND c.role = 'primary'
     WHERE s.user_id = ?`,
  )
    .bind(userId)
    .all<{ artist_id: string; score: number }>();
  const perArtist = new Map<string, number[]>();
  for (const r of spreads.results) perArtist.set(r.artist_id, [...(perArtist.get(r.artist_id) ?? []), r.score]);
  const typicalSpread = mean([...perArtist.values()].filter((s) => s.length >= 4).map(sd));
  return { libraryAverage, ranking, typicalSpread };
}

export async function artistBreakdown(userId: string, artistId: string): Promise<ArtistBreakdown | null> {
  const facts = await trackFacts(userId, { artistId });
  if (facts.length < 3) return null;
  const [{ libraryAverage, ranking, typicalSpread }, albumScoreMap] = await Promise.all([
    // Rankings move with ratings, not imports (scoresStamp).
    byScores('artist-ranks:v4', userId, () => libraryRanks(userId)),
    albumScores(userId),
  ]);

  const scores = facts.map((f) => f.score);
  const sorted = [...facts].sort((a, b) => b.score - a.score);
  const ordered = [...scores].sort((a, b) => a - b);
  const median = ordered.length % 2 ? ordered[(ordered.length - 1) / 2]! : (ordered[ordered.length / 2 - 1]! + ordered[ordered.length / 2]!) / 2;
  const spread = sd(scores);
  const position = ranking.findIndex((r) => r.artist_id === artistId);

  const albums = new Map<string, { id: string; title: string; scores: number[] }>();
  for (const f of facts)
    if (f.albumId) {
      const a = albums.get(f.albumId) ?? { id: f.albumId, title: f.albumTitle ?? '', scores: [] };
      a.scores.push(f.score);
      albums.set(f.albumId, a);
    }

  return {
    rated: facts.length,
    average: mean(scores),
    median,
    best: { id: sorted[0]!.id, title: sorted[0]!.title, score: sorted[0]!.score, level: scores.filter((s) => s === sorted[0]!.score).length - 1 },
    worst: { id: sorted.at(-1)!.id, title: sorted.at(-1)!.title, score: sorted.at(-1)!.score, level: scores.filter((s) => s === sorted.at(-1)!.score).length - 1 },
    spread,
    steadiness: !typicalSpread ? 'typical' : spread < typicalSpread * 0.7 ? 'steady' : spread > typicalSpread * 1.3 ? 'uneven' : 'typical',
    versusLibrary: mean(scores) - libraryAverage,
    rank: position >= 0 ? { position: position + 1, of: ranking.length } : null,
    // Each album's own score, as its page shows it (weighted by length and
    // kind, with the weights chosen), not a plain average of these tracks.
    albums: [...albums.values()]
      .filter((a) => a.scores.length >= 2)
      .map((a) => {
        const scored = albumScoreMap[a.id];
        return { id: a.id, title: a.title, average: scored?.quality ?? mean(a.scores), tracks: scored?.rated ?? a.scores.length, of: scored?.tracks ?? null, rank: scored?.rank ?? mean(a.scores) };
      })
      .sort((a, b) => b.rank - a.rank)
      .map(({ rank: _rank, ...a }) => a),
    findings: discover(facts, { artistId, limit: 6, minGroup: 3 }),
    libraryAverage,
    songs: sorted.map((f) => ({ title: f.title, score: f.score })),
  };
}
