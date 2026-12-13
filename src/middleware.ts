import type { APIContext, MiddlewareNext } from 'astro';
import { defineMiddleware } from 'astro:middleware';
import { env } from 'cloudflare:workers';
import { verifyAccessJwt, type AccessIdentity } from './lib/auth/access';
import { userForEmail } from './lib/auth/user';
import { devCold } from './lib/library-cache';
import { inRequest } from './lib/request-scope';
import {
  bumpWrites,
  currentStamps,
  forgetStamp,
  isCacheablePage,
  isKeepable,
  movesPages,
  pageKey,
  pagesToWarm,
  PAGE_MAX_AGE,
  RENDERED_HEADER,
  siteStamps,
  STAMP_HEADER,
  verdict,
  WARM_HEADER,
  warmToken,
  WRITES_HEADER,
  type Stamps,
} from './lib/page-cache';
import { LISTS } from './lib/kept-pages';
import { bodyText, pagesTouched } from './lib/touched';
import { THEME_COOKIE } from './lib/theme';

/** Paths behind the Access policy. Everything else is public. */
function isProtected(pathname: string): boolean {
  return (
    pathname === '/manage' ||
    pathname.startsWith('/manage/') ||
    pathname.startsWith('/edit/') ||
    pathname === '/queue' ||
    pathname.startsWith('/api/write/') ||
    pathname === '/api/query' ||
    pathname === '/query'
  );
}

async function identify(request: Request, cookie: string | undefined): Promise<AccessIdentity | null> {
  // Local development has no Access in front of it.
  if (import.meta.env.DEV) {
    return env.DEV_ACCESS_EMAIL ? { email: env.DEV_ACCESS_EMAIL } : null;
  }

  const teamDomain: string = env.ACCESS_TEAM_DOMAIN;
  const audience: string = env.ACCESS_AUD;
  if (!teamDomain || !audience) return null; // Fail closed when unconfigured.

  // Access injects the header on protected paths; the cookie lets public
  // pages recognise a signed-in visitor too.
  const token = request.headers.get('Cf-Access-Jwt-Assertion') ?? cookie;
  if (!token) return null;

  try {
    return await verifyAccessJwt(token, { teamDomain, audience });
  } catch (error) {
    console.error('Access verification failed', error);
    return null;
  }
}

/**
 * Where the management pages used to live (/edit, /edit/jobs…): moved to
 * /manage, the queue to /queue. Old addresses still arrive somewhere.
 * Editing one thing (/edit/album/…, /edit/rate/…) stays under /edit.
 */
const MOVED = /^\/edit(?:\/(backups|files|genres|history|import|jobs|refresh|review|roles|spotify|weights)(\/.*)?)?\/?$/;
function movedTo(pathname: string): string | null {
  if (pathname === '/edit/queue') return '/queue';
  const m = MOVED.exec(pathname);
  if (!m) return null;
  return m[1] ? `/manage/${m[1]}${m[2] ?? ''}` : '/manage';
}

// Each request in its own scope (src/lib/request-scope.ts); in development, metered.
export const onRequest = defineMiddleware((context, next) =>
  inRequest(() => (import.meta.env.DEV ? metered(context, next) : handle(context, next))),
);

/** Development: logs each page's D1 rows read (src/lib/dev/rows-meter.ts). */
async function metered(context: APIContext, next: MiddlewareNext): Promise<Response> {
  const meter = await import('./lib/dev/rows-meter');
  meter.meterRows(env.DB);
  return meter.counted(async (report) => {
    // ?__cold: as after a rating, with the library cache empty.
    const cold = context.url.searchParams.has('__cold');
    devCold.on = cold;
    const response = await handle(context, next);
    return meter.reportWhenDone(response, () => {
      devCold.on = false;
      report(`${context.request.method} ${context.url.pathname}${cold ? ' (cold)' : ''}`);
    });
  });
}

async function handle(context: APIContext, next: MiddlewareNext): Promise<Response> {
  // Pictures are public and the same for everyone: no sign-in check and no
  // database read before each one (a page can show eighty).
  if (context.url.pathname.startsWith('/art/')) return next();

  const moved = movedTo(context.url.pathname);
  if (moved) return context.redirect(`${moved}${context.url.search}`, 301);

  // A kept page's check on the site's state needs no sign-in: begun now, it runs alongside it.
  const early =
    !import.meta.env.DEV && context.request.method === 'GET' && isCacheablePage(context.url.pathname) ? currentStamps() : null;
  early?.catch(() => {});
  const identity = await identify(context.request, context.cookies.get('CF_Authorization')?.value);
  context.locals.user = identity ? await userForEmail(identity.email) : null;

  if (isProtected(context.url.pathname) && !context.locals.user) {
    return new Response('Sign-in required.', {
      status: 401,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  // A write moves the site's state: what people do moves every page's key
  // (bumpWrites, before answering, so their next page is fresh), and this
  // isolate forgets its remembered stamps.
  if (context.request.method !== 'GET' && context.request.method !== 'HEAD') {
    const moves = Boolean(context.locals.user) && movesPages(context.url.pathname);
    // Read from a copy before the write consumes the body: the ids it names.
    const body = moves ? bodyText(context.request) : Promise.resolve('');
    const response = await next();
    if (moves) {
      const referer = context.request.headers.get('referer');
      const pages = await pagesTouched(context.url, await body, referer).catch((error) => {
        console.warn('Touched pages failed', error);
        return ['*'];
      });
      await bumpWrites(pages).catch((error) => console.warn('Writes stamp failed', error));
      forgetStamp();
      // The touched pages rendered again behind the answer, so going to one finds it kept.
      const ctx = (context.locals as { cfContext?: { waitUntil(p: Promise<unknown>): void } }).cfContext;
      const from = referer ? new URL(referer, context.url).pathname : null;
      if (ctx && !import.meta.env.DEV) ctx.waitUntil(warm(pagesToWarm(pages, from), context));
    }
    forgetStamp();
    return softAnswer(context.request, response);
  }

  // Public pages come from the edge cache (see src/lib/page-cache.ts), and
  // one kept at an older state of the site is served while it is rendered
  // again behind it. Not in development, where the code changes.
  if (import.meta.env.DEV || context.request.method !== 'GET' || !isCacheablePage(context.url.pathname)) return next();
  const cache = (caches as unknown as { default: Cache }).default;
  const ctx = (context.locals as { cfContext?: { waitUntil(p: Promise<unknown>): void } }).cfContext;
  const key = pageKey(context.url, context.locals.user?.id ?? null, context.cookies.get(THEME_COOKIE)?.value);
  let stamps: Stamps;
  try {
    // Asked for by the site itself after a write: rendered at the state as it is now, not as remembered.
    const warming = context.request.headers.get(WARM_HEADER) === warmToken();
    // The kept page and the site's state at once: neither waits on the other.
    const [current, hit] = warming ? [await siteStamps(), null] : await Promise.all([early ?? currentStamps(), cache.match(key)]);
    stamps = current;
    const judged = hit ? verdict(hit, stamps, context.url.pathname) : 'dirty';
    if (hit && judged !== 'dirty') {
      if (ctx && judged === 'stale' && !refreshing.has(key.url)) {
        refreshing.add(key.url);
        ctx.waitUntil(
          next()
            .then((fresh) => (isKeepable(fresh) ? cache.put(key, toKeep(fresh, current)) : undefined))
            .catch((error) => console.warn('Page refresh failed', error))
            .finally(() => refreshing.delete(key.url)),
        );
      }
      // The edge keeps it; the browser asks again each time, so a new rating shows at once.
      return forVisitor(hit);
    }
  } catch (error) {
    console.warn('Page cache unavailable', error);
    return next();
  }

  if (ctx && context.locals.user) keepTabsAhead(context, ctx);
  const response = await next();
  if (!isKeepable(response)) return response;
  const kept = toKeep(response, stamps);
  const copy = kept.clone();
  // The visitor gets the page as it streams; the copy is stored once it has.
  const stored = cache.put(key, copy).catch((error) => console.warn('Page cache put failed', error));
  if (ctx) ctx.waitUntil(stored);
  return forVisitor(kept);
}

/** Renders pages through the site itself, as the person who wrote, one after another: kept for their next visit. */
async function warm(paths: string[], context: APIContext): Promise<void> {
  const headers = new Headers({ [WARM_HEADER]: warmToken() });
  const cookie = context.request.headers.get('cookie');
  if (cookie) headers.set('cookie', cookie);
  for (const path of paths) {
    try {
      const response = await env.SELF.fetch(new Request(new URL(path, context.url.origin), { headers }));
      await response.body?.cancel();
    } catch (error) {
      console.warn('Warming failed', path, error);
    }
  }
}

/** Asked for by SoftForms (src/components/SoftForms.astro) on the saves it sends. */
const SOFT_HEADER = 'x-soft-form';
/** Where the save leads, for SoftForms to go to itself. */
const SOFT_LOCATION = 'x-soft-location';

/**
 * A save sent by the page's own script answers where it leads, not the page
 * there: fetch followed the redirect, so the next page was rendered for it,
 * thrown away, and rendered again when it went there (every rating on the
 * queue waited on two renders of the queue). An ordinary form still gets
 * the redirect.
 */
function softAnswer(request: Request, response: Response): Response {
  if (request.headers.get(SOFT_HEADER) !== '1') return response;
  // Those that set cookies (Astro adds them to the response it was given) answer as they were.
  if (SETS_COOKIES.some((p) => new URL(request.url).pathname.startsWith(p))) return response;
  const location = response.headers.get('location');
  if (!location || response.status < 300 || response.status >= 400) return response;
  return new Response(null, { status: 200, headers: { [SOFT_LOCATION]: location, 'Cache-Control': 'no-store' } });
}
const SETS_COOKIES = ['/api/theme', '/api/write/spotify/'];

/** Who this isolate has already kept the tabs' pages for (viewer and theme): once each. */
const tabsKeptFor = new Set<string>();

/**
 * A deploy leaves no page kept (the build is in the key), so each tab's page
 * took seconds the first time. The first page a signed-in visitor misses after
 * one also renders the other tabs' pages behind it, those not kept yet.
 */
function keepTabsAhead(context: APIContext, ctx: { waitUntil(p: Promise<unknown>): void }): void {
  if (context.request.headers.get(WARM_HEADER)) return;
  const viewer = context.locals.user!.id;
  const theme = context.cookies.get(THEME_COOKIE)?.value;
  const who = `${viewer}:${theme ?? ''}`;
  if (tabsKeptFor.has(who)) return;
  tabsKeptFor.add(who);
  const cache = (caches as unknown as { default: Cache }).default;
  const job = (async () => {
    const missing: string[] = [];
    for (const path of LISTS) {
      if (path === context.url.pathname) continue;
      if (!(await cache.match(pageKey(new URL(path, context.url.origin), viewer, theme)))) missing.push(path);
    }
    await warm(missing, context);
  })().catch((error) => console.warn('Keeping the tabs failed', error));
  ctx.waitUntil(job);
}

/** Pages being rendered again behind a visit, in this isolate: one at a time each. */
const refreshing = new Set<string>();

/** A rendered page as the edge keeps it: for a day, with the state and time it was rendered at. */
function toKeep(response: Response, stamps: Stamps): Response {
  const kept = new Response(response.body, response);
  kept.headers.set('Cache-Control', `public, max-age=${PAGE_MAX_AGE}`);
  kept.headers.set(STAMP_HEADER, stamps.full);
  kept.headers.set(WRITES_HEADER, String(stamps.writes));
  kept.headers.set(RENDERED_HEADER, String(Date.now()));
  return kept;
}

/** A kept page as sent: browsers revalidate, so the next visit asks again and the edge answers. */
function forVisitor(kept: Response): Response {
  const served = new Response(kept.body, kept);
  served.headers.set('Cache-Control', 'private, no-cache');
  // How old the page is, in seconds (HTTP's Age): 0 when rendered for this visit.
  const rendered = Number(kept.headers.get(RENDERED_HEADER) ?? 0);
  if (rendered) served.headers.set('Age', String(Math.max(0, Math.round((Date.now() - rendered) / 1000))));
  served.headers.delete(STAMP_HEADER);
  served.headers.delete(RENDERED_HEADER);
  served.headers.delete(WRITES_HEADER);
  return served;
}
