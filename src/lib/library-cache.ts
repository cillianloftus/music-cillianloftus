/**
 * Caching for whole-library computations (every track's facts, artists'
 * likeness, rankings). The key carries a stamp of the library's state
 * (the latest rating and edit, how far each big table has grown, covers
 * and pictures), so any change anywhere makes a fresh key: nothing is ever
 * stale, and nothing needs clearing by hand.
 */

import { env } from 'cloudflare:workers';
import { CHANGE_VERSIONS } from './page-cache';
import { perRequest } from './request-scope';

/**
 * A short string that changes whenever the library or a user's ratings or
 * plays do. It runs before every cached read, so it must cost next to
 * nothing in rows read (D1 bills and caps them): the big tables are only
 * ever added to, so their highest rowid moves with them and costs one seek,
 * where counting them read every row (58,000 credits) each time. Ratings
 * are append-only too, so the highest rowid stands for every user's. Covers
 * and pictures change in place; triggers count their changes
 * (CHANGE_VERSIONS), where counting them read about 4,000 rows a stamp.
 *
 * Worked out once per request (about 60 rows), so every section of a page
 * sees the same stamp. Not remembered between requests: another isolate's
 * remembered stamp could show a page from before a rating just made.
 */
export function libraryStamp(userId: string | null): Promise<string> {
  return perRequest(`library-stamp:${userId ?? ''}`, () => readLibraryStamp(userId));
}

async function readLibraryStamp(userId: string | null): Promise<string> {
  const row = await env.DB.prepare(
    `SELECT (SELECT max(rated_at) FROM rating WHERE user_id = ?1) AS rated,
            -- Only for a user's values: those for no one (artists' likeness,
            -- the library's shape) do not move with ratings.
            (SELECT max(rowid) FROM rating WHERE ?1 IS NOT NULL) AS ratings,
            (SELECT max(rowid) FROM play) AS plays,
            (SELECT max(rowid) FROM artist_credit) AS credits,
            (SELECT max(rowid) FROM genre_tag) AS genres,
            (SELECT max(rowid) FROM artist) AS artists,
            (SELECT max(rowid) FROM release_group) AS releases,
            -- Editions and tracks added to an album already here; merges,
            -- which move tracks and ratings in place but always leave a redirect.
            (SELECT max(rowid) FROM release) AS editions,
            (SELECT max(rowid) FROM track) AS tracks,
            (SELECT max(rowid) FROM entity_redirect) AS merges,
            -- Hand edits: a rename or a picture order changes no count.
            (SELECT max(edited_at) FROM field_override) AS edits,
            -- Pictures found later (a cover, an artist photo), and the genre tree.
            ${CHANGE_VERSIONS} AS changed`,
  )
    .bind(userId)
    .first<Record<string, string | number | null>>();
  return Object.values(row ?? {}).join(':');
}

/**
 * The library stamp without ratings and plays: what is in the catalogue
 * (albums, artists, credits, genres, editions, merges, hand edits,
 * pictures). For readings of the catalogue alone, which a rating, the
 * commonest write, should not void (the queue's albums, 100,000 rows).
 */
function catalogueStamp(): Promise<string> {
  return perRequest('catalogue-stamp', async () => {
    const row = await env.DB.prepare(
      `SELECT (SELECT max(rowid) FROM artist_credit) AS credits,
              (SELECT max(rowid) FROM genre_tag) AS genres,
              (SELECT max(rowid) FROM artist) AS artists,
              (SELECT max(rowid) FROM release_group) AS releases,
              (SELECT max(rowid) FROM release) AS editions,
              (SELECT max(rowid) FROM track) AS tracks,
              (SELECT max(rowid) FROM entity_redirect) AS merges,
              (SELECT max(edited_at) FROM field_override) AS edits,
              ${CHANGE_VERSIONS} AS changed`,
    ).first<Record<string, string | number | null>>();
    return Object.values(row ?? {}).join(':');
  });
}

/** The value under name while the catalogue stands (catalogueStamp): unmoved by ratings and plays. */
export async function byCatalogue<T>(name: string, work: () => Promise<T>): Promise<T> {
  return keptOrWorkedOut(`cat:${BUILD}:${name}:${await catalogueStamp()}`, 7, work);
}

declare const __DATA_ID__: string | undefined;
/**
 * The data code of this deploy (a hash of src/lib, the frontmatter and the
 * migrations, set at build: astro.config.mjs dataId). In every key, so a
 * value worked out by older code, in an older shape, is never read by newer
 * code; a deploy that changes only what the browser sees keeps them all.
 */
const BUILD = typeof __DATA_ID__ === 'string' ? __DATA_ID__ : 'test';

/**
 * Development only: work everything out as if the cache were empty, to
 * measure a page as it is after a rating (the dev meter sets it for a
 * request with ?__cold).
 */
export const devCold = { on: false };

const DAY = 24 * 60 * 60;

/** What is kept under key, or null (nothing kept, no cache, or measuring cold). */
async function kept<T>(key: string): Promise<T | null> {
  if (devCold.on) return null;
  try {
    return await env.CACHE.get<T>(key, 'json');
  } catch {
    return null; // No cache: work it out.
  }
}

async function keep(key: string, value: unknown, days: number): Promise<void> {
  try {
    await env.CACHE.put(key, JSON.stringify(value), { expirationTtl: days * DAY });
  } catch {
    /* Uncached is only slower. */
  }
}

/** The value under key: kept, or worked out and kept; once per request however often asked. */
function keptOrWorkedOut<T>(key: string, days: number, work: () => Promise<T>): Promise<T> {
  return perRequest(key, async () => {
    const hit = await kept<{ value: T }>(key);
    if (hit) return hit.value;
    const value = await work();
    await keep(key, { value }, days);
    return value;
  });
}

const libraryKey = async (name: string, userId: string | null) => `lib:${BUILD}:${name}:${userId ?? '-'}:${await libraryStamp(userId)}`;

/**
 * The value under name for this library state, worked out and kept when
 * missing. Within one request it is looked up once, however many sections
 * ask for it at the same time (a user's album scores, say).
 */
export async function byLibrary<T>(name: string, userId: string | null, work: () => Promise<T>): Promise<T> {
  return keptOrWorkedOut(await libraryKey(name, userId), 7, work);
}

/**
 * A stamp that moves only with what scores depend on: a rating (append-only,
 * so the highest rowid), the scores version (weights, track kinds, gut
 * conversions bump it, 0051 and gut-calibration.ts), and a merge. Not with
 * an import: an album just imported has no ratings, so no score. During a
 * discography import the library stamp moved every few seconds and album
 * scores, about 25,000 rows each time, were worked out 512 times in a day.
 */
function scoresStamp(): Promise<string> {
  return perRequest('scores-stamp', async () => {
    const row = await env.DB.prepare(
      `SELECT (SELECT max(rowid) FROM rating) AS ratings,
              (SELECT value FROM app_setting WHERE key = 'scores_version') AS version,
              (SELECT max(rowid) FROM entity_redirect) AS merges`,
    ).first<Record<string, string | number | null>>();
    return Object.values(row ?? {}).join(':');
  });
}

/** The value under name while scores stand (scoresStamp): album scores, rankings by score. */
export async function byScores<T>(name: string, userId: string | null, work: () => Promise<T>): Promise<T> {
  return keptOrWorkedOut(`scores:${BUILD}:${name}:${userId ?? '-'}:${await scoresStamp()}`, 7, work);
}

/**
 * The value under name while scores stand and no play is added: for
 * rankings that blend the two (an artist's favourite tracks, 150,000 rows
 * to work out for Logic), which an import, adding only unrated and
 * unplayed songs, cannot move. And by the day: plays heard before their
 * song was imported join it in the nightly rematch, in place.
 */
export async function byScoresAndPlays<T>(name: string, userId: string | null, work: () => Promise<T>, now = new Date()): Promise<T> {
  const plays = await perRequest('plays-stamp', async () => String((await env.DB.prepare(`SELECT max(rowid) AS n FROM play`).first<number>('n')) ?? 0));
  const day = now.toISOString().slice(0, 10);
  return keptOrWorkedOut(`scores-plays:${BUILD}:${name}:${userId ?? '-'}:${await scoresStamp()}:${plays}:${day}`, 2, work);
}

/**
 * The value under name for a stamp the caller reads itself, when neither
 * the library nor the scores is the right thing to follow: the review
 * queue's index moves only when new items are raised (anomaly rowids).
 */
export function byStamp<T>(name: string, stamp: string, work: () => Promise<T>): Promise<T> {
  return keptOrWorkedOut(`stamp:${BUILD}:${name}:${stamp}`, 2, work);
}

/**
 * The value under name for this hour (UTC) and the genre tree's version:
 * for whole-library readings of genres, which a discography import would
 * otherwise void every few seconds, but which a change to the tree (a
 * rename, a move, a merge) must show at once.
 */
export async function byHourAndGenres<T>(name: string, work: () => Promise<T>, now = new Date()): Promise<T> {
  const version = await perRequest('genres-version', async () =>
    String((await env.DB.prepare(`SELECT value FROM app_setting WHERE key = 'genres_version'`).first<string>('value')) ?? '0'),
  );
  return keptOrWorkedOut(`hour:${BUILD}:${name}:${now.toISOString().slice(0, 13)}:${version}`, 1, work);
}

/**
 * The value under name for today (UTC), worked out at most once a day. For
 * readings that one import barely moves and that are dear to work out
 * (which artists are close to which: 90,000 rows for a big artist), where
 * byLibrary would work them out again after every album imported.
 */
export function byDay<T>(name: string, work: () => Promise<T>, now = new Date()): Promise<T> {
  return keptOrWorkedOut(`day:${BUILD}:${name}:${now.toISOString().slice(0, 10)}`, 2, work);
}

/**
 * A map by id, kept for this library state and grown as ids are asked for:
 * only ids it does not hold yet are worked out (`work` gets those and
 * answers for them), and the grown map is kept. For per-item facts that do
 * not change when something is rated, asked for over a set that does (every
 * rated track): a new rating costs one item, not all of them again. An id
 * `work` gives nothing for is kept as null, so it is not asked again.
 */
export async function byLibraryMap<V>(
  name: string,
  userId: string | null,
  ids: string[],
  work: (missing: string[]) => Promise<Record<string, V>>,
): Promise<Record<string, V | null>> {
  return grownMap(await libraryKey(name, userId), ids, work);
}

/**
 * As byLibraryMap, but kept for the day (UTC) rather than the library's
 * state: for per-item facts an import elsewhere does not touch (a track's
 * album, credits and genres), which byLibraryMap worked out again whole
 * after every album imported.
 *
 * Not keyed by the deploy, unlike the rest: these are filled a song at a
 * time across the whole library, and every deploy refilled them (the
 * listen matcher's names alone, 940,000 rows; four deploys on 13 Dec). The
 * name's version (`track-parts:v3`) is what guards the shape: change the
 * shape of a value, change the version.
 */
export function byDayMap<V>(
  name: string,
  ids: string[],
  work: (missing: string[]) => Promise<Record<string, V>>,
  now = new Date(),
): Promise<Record<string, V | null>> {
  return grownMap(`daymap:${name}:${now.toISOString().slice(0, 10)}`, ids, work);
}

/**
 * As byLibraryMap, but kept while the catalogue stands (catalogueStamp): for
 * per-item facts of the catalogue alone (a song's albums, an album's track
 * list), asked for over a set that every rating grows. A rating costs only
 * the items it adds; an import starts the map again. Keyed by the deploy:
 * the catalogue moves often enough that a deploy's refill is nothing.
 */
export async function byCatalogueMap<V>(
  name: string,
  ids: string[],
  work: (missing: string[]) => Promise<Record<string, V>>,
): Promise<Record<string, V | null>> {
  return grownMap(`catmap:${BUILD}:${name}:${await catalogueStamp()}`, ids, work);
}

async function grownMap<V>(
  key: string,
  ids: string[],
  work: (missing: string[]) => Promise<Record<string, V>>,
): Promise<Record<string, V | null>> {
  const held = (await kept<Record<string, V | null>>(key)) ?? {};
  const missing = ids.filter((id) => !(id in held));
  if (missing.length === 0) return held;
  const found = await work(missing);
  const grown = { ...held };
  for (const id of missing) grown[id] = found[id] ?? null;
  await keep(key, grown, 7);
  return grown;
}
