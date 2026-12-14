/**
 * Whole rendered pages, kept in Cloudflare's edge cache (free, uncapped,
 * per data centre) under a key that carries the site's state. A page is
 * worked out once per change to the library and served from the cache
 * until the next one, so a visit costs one small stamp query instead of
 * the page's every read against D1's daily cap.
 *
 * Two stamps (22 Nov). What someone does on the site (a rating, an edit, a
 * merge, a playlist: any write, counted in writes_version) is in the key,
 * so their next page is never stale. Everything else that moves (imports,
 * the cron, listens synced, covers found) changes the full stamp, kept in
 * the cached page: a page whose full stamp has moved, or that is over a
 * quarter of an hour old (relative times, daily picks), is served at once
 * and rendered again behind it for the next visit. Before, the full stamp
 * was the key: with imports running every minute nearly every visit was
 * rendered from nothing (the home page in 6 s).
 */

import { env } from 'cloudflare:workers';

/** Public pages that show the library. Tools, forms and APIs are never cached. */
export function isCacheablePage(pathname: string): boolean {
  if (['/', '/albums', '/artists', '/diary', '/genres', '/insights', '/lists', '/playlists'].includes(pathname)) return true;
  // The front page's sections, fetched as the scroll comes near (home-parts.ts).
  if (/^\/home\/[a-z-]+$/.test(pathname)) return true;
  if (pathname.endsWith('/elsewhere')) return false; // fetched from other services, cached on its own
  return /^\/(artist|album|track|genre|descriptor|year|playlist|label|list)\/[^/]+$/.test(pathname) || /^\/artist\/[^/]+\/tracks$/.test(pathname);
}

/** How long the edge may keep a page, in seconds: a day, served stale and refreshed (FRESH_MS). */
export const PAGE_MAX_AGE = 24 * 60 * 60;
/** A kept page older than this is refreshed behind the visit it serves. */
export const FRESH_MS = 15 * 60 * 1000;
/** On a kept page: the full stamp it was rendered at, and when. */
export const STAMP_HEADER = 'x-page-stamp';
export const RENDERED_HEADER = 'x-page-rendered';
/** On a kept page: the count of writes when it was rendered. */
export const WRITES_HEADER = 'x-page-writes';

/**
 * What changes in place without growing a table: covers, artist pictures,
 * the genre tree (migration 0049), weights and track kinds, which move
 * scores (0051), and catalogue rows deleted or filled in place, which no
 * highest rowid shows (0052). Triggers bump a number in app_setting for
 * each, so reading them is a few lookups where counting them read about
 * 4,000 rows.
 */
export const CHANGE_VERSIONS = `(SELECT group_concat(key || '=' || value) FROM app_setting
   WHERE key IN ('covers_version', 'pictures_version', 'genres_version', 'scores_version', 'library_version'))`;

/**
 * A short string that moves whenever anything a public page shows does.
 * Tables only ever added to are stamped by their highest rowid (one seek,
 * not a count): ratings are append-only, so theirs alone covers every
 * user's ratings. What changes in place is stamped by CHANGE_VERSIONS;
 * small tables are read whole.
 */
export async function siteStamp(): Promise<string> {
  return (await siteStamps()).full;
}

/** One write's pages that must show it at once: paths, a path and all below it, or '*' for every page. */
export interface DirtyEntry {
  /** The writes_version the write moved it to. */
  v: number;
  p: string[];
}

export interface Stamps {
  /** How many writes people have made on the site (writes_version). */
  writes: number;
  /** Each recent write's pages, oldest first (dirty_pages, the last DIRTY_KEPT). */
  dirty: DirtyEntry[];
  /** Moves with anything a page shows: a kept page rendered at another is refreshed. */
  full: string;
}

/** How many writes' pages are remembered: a page kept from before them is rendered again at once. */
export const DIRTY_KEPT = 200;

export async function siteStamps(): Promise<Stamps> {
  const row = await env.DB.prepare(
    `SELECT (SELECT value FROM app_setting WHERE key = 'writes_version') AS writes,
            (SELECT value FROM app_setting WHERE key = 'dirty_pages') AS dirty,
            (SELECT max(rowid) FROM rating) AS ratings,
            (SELECT max(rowid) FROM play) AS plays,
            (SELECT max(rowid) FROM artist) AS artists,
            (SELECT max(rowid) FROM release_group) AS releaseGroups,
            (SELECT max(rowid) FROM release) AS releases,
            (SELECT max(rowid) FROM recording) AS recordings,
            (SELECT max(rowid) FROM artist_credit) AS credits,
            (SELECT max(rowid) FROM track) AS tracks,
            -- Merges move rows in place but always leave a redirect.
            (SELECT max(rowid) FROM entity_redirect) AS merges,
            (SELECT max(rowid) FROM genre_tag) AS tags,
            ${CHANGE_VERSIONS} AS changed,
            (SELECT max(edited_at) FROM field_override) AS edits,
            (SELECT max(updated_at) || ':' || count(*) FROM definition) AS playlists,
            (SELECT count(*) FROM definition_pin) AS pins,
            (SELECT count(*) FROM definition_exclude) AS excludes,
            (SELECT max(rowid) FROM definition_run) AS runs,
            (SELECT max(rowid) || ':' || count(*) FROM holding) AS holdings,
            (SELECT group_concat(id) FROM weights WHERE active = 1) AS weights`,
  ).first<Record<string, string | number | null>>();
  const { dirty, ...rest } = row ?? {};
  let entries: DirtyEntry[] = [];
  try {
    entries = dirty ? (JSON.parse(String(dirty)) as DirtyEntry[]) : [];
  } catch {
    /* Unreadable: as if none were remembered, so every older page renders again. */
  }
  return {
    writes: Number(row?.writes ?? 0) || 0,
    dirty: entries,
    // The deploy too: a page kept by the last one is served and rendered again behind
    // the visit, not thrown away (its scripts and styles stay served, keep-assets.mjs).
    full: fingerprint([BUILD, ...Object.values(rest)].join('\u0000')),
  };
}

/** Whether a page shows a path marked by a write: the path itself, anything below it, or every page. */
export function marks(path: string, marked: string): boolean {
  return marked === '*' || path === marked || path.startsWith(`${marked}/`);
}

/**
 * What to do with a kept page: serve it as it is (fresh), serve it and
 * render it again behind the visit (stale), or render it now (dirty).
 *
 * Dirty: a write since it was kept marked this page (its own song, album
 * or artist, the page it was made on, home after a rating; writes.ts
 * decides), or the writes since are older than those remembered. Their
 * next view must show what they did. Every other page a write leaves as it
 * is, served at once and refreshed behind: before (22 Nov to 13 Dec) every
 * write moved every page's key, so after each rating every page was
 * rendered from nothing (2 to 6 s).
 */
export function verdict(kept: Response, stamps: Stamps, path: string, now = Date.now()): 'fresh' | 'stale' | 'dirty' {
  const keptWrites = Number(kept.headers.get(WRITES_HEADER) ?? NaN);
  if (!Number.isFinite(keptWrites)) return 'dirty';
  if (keptWrites < stamps.writes) {
    const since = stamps.dirty.filter((e) => e.v > keptWrites);
    // Writes since that are no longer remembered: any of them could have been this page's.
    const remembered = since.length >= stamps.writes - keptWrites;
    if (!remembered || since.some((e) => e.p.some((p) => marks(path, p)))) return 'dirty';
    return 'stale';
  }
  return isStale(kept, stamps.full, now) ? 'stale' : 'fresh';
}

/**
 * Writes that change no page: the player's commands and listens, loudness
 * measured, notification and playing settings. Every other write by a
 * signed-in person moves writes_version (bumpWrites).
 */
const QUIET_WRITES = ['/api/write/player', '/api/write/audio/played', '/api/write/audio/loudness', '/api/write/push', '/api/write/play-prefer', '/api/write/today'];
export const movesPages = (pathname: string) => !QUIET_WRITES.some((p) => pathname === p || pathname.startsWith(`${p}/`));

/**
 * Someone changed something: the count of writes moves, and the pages it
 * touched are remembered with it, so those render again on their next view
 * and every other page is served as kept and refreshed behind (verdict).
 * Two writes at once may both read the list and one keep its entry; the
 * other's then counts as forgotten, and every page older than it renders
 * again: slower, never stale.
 */
export async function bumpWrites(pages: string[] = ['*']): Promise<void> {
  const v = await env.DB.prepare(
    `INSERT INTO app_setting (key, value) VALUES ('writes_version', '1')
     ON CONFLICT (key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
     RETURNING CAST(value AS INTEGER) AS v`,
  ).first<number>('v');
  if (v == null) return;
  const held = await env.DB.prepare(`SELECT value FROM app_setting WHERE key = 'dirty_pages'`).first<string>('value');
  let list: DirtyEntry[] = [];
  try {
    list = held ? (JSON.parse(held) as DirtyEntry[]) : [];
  } catch {
    list = [];
  }
  list.push({ v, p: [...new Set(pages)].slice(0, 60) });
  list.sort((a, b) => a.v - b.v);
  await env.DB.prepare(`INSERT INTO app_setting (key, value) VALUES ('dirty_pages', ?1) ON CONFLICT (key) DO UPDATE SET value = excluded.value`)
    .bind(JSON.stringify(list.slice(-DIRTY_KEPT)))
    .run();
}

/** A short, stable digest of a string (FNV-1a, 32-bit), for keys. */
export function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

// One stamp serves a burst of requests: a page and its partials, or a crawler.
// Short: another isolate's write is seen within this.
const MEMO_MS = 5_000;
let memo: { value: Stamps; at: number } | null = null;

export async function currentStamps(now = Date.now()): Promise<Stamps> {
  if (memo && now - memo.at < MEMO_MS) return memo.value;
  const value = await siteStamps();
  memo = { value, at: now };
  return value;
}

export async function currentStamp(now = Date.now()): Promise<string> {
  return (await currentStamps(now)).full;
}

/** Whether a kept page should be rendered again behind the visit it serves. */
export function isStale(kept: Response, full: string, now = Date.now()): boolean {
  const rendered = Number(kept.headers.get(RENDERED_HEADER) ?? 0);
  return kept.headers.get(STAMP_HEADER) !== full || !rendered || now - rendered > FRESH_MS;
}

/** Forget the remembered stamp: after a write in this isolate, so its own pages are fresh at once. */
export function forgetStamp(): void {
  memo = null;
}

declare const __BUILD_ID__: string | undefined;
/** This deploy (set at build, see astro.config.mjs); absent in tests. */
const BUILD = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'test';

/**
 * A page asked for by the site itself after a write (middleware.ts warm):
 * rendered and kept whatever is kept, at the state read then. Carries this
 * deploy's id, which is never sent out, so no one else can make the site
 * render pages on demand.
 */
export const WARM_HEADER = 'x-page-warm';
export const warmToken = () => BUILD;

/**
 * Which of a write's pages to render again behind it: the page it was made
 * on first (where they go back to), then a song's album, the song, home.
 * At most WARM_MAX: rating an album song by song would otherwise render its
 * artist's page a dozen times over.
 */
export const WARM_MAX = 3;
export function pagesToWarm(pages: string[], referer: string | null): string[] {
  const concrete = pages.filter((p) => p !== '*' && isCacheablePage(p));
  const order = (p: string) => (p === referer ? 0 : p.startsWith('/album/') ? 1 : p.startsWith('/track/') ? 2 : p === '/' ? 3 : 4);
  return concrete
    .filter((p) => order(p) < 4)
    .sort((a, b) => order(a) - order(b))
    .slice(0, WARM_MAX);
}

/**
 * The cache key for a page as one viewer, in one theme. Not the site's
 * state nor the deploy: a kept page carries the state and build it was
 * rendered at (STAMP_HEADER, WRITES_HEADER), and verdict() decides whether
 * that will do. Before 13 Dec each deploy left every page to render anew.
 */
export function pageKey(url: URL, viewer: string | null, theme: string | undefined): Request {
  const key = new URL(url.pathname + url.search, url.origin);
  key.searchParams.set('__viewer', viewer ?? 'anyone');
  key.searchParams.set('__theme', theme ?? 'default');
  return new Request(key.toString(), { method: 'GET' });
}

/** Whether a rendered response may be kept: a whole page, for anyone, that sets nothing. */
export function isKeepable(response: Response): boolean {
  return (
    response.status === 200 &&
    (response.headers.get('Content-Type') ?? '').startsWith('text/html') &&
    !response.headers.has('Set-Cookie')
  );
}
