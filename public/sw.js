// The service worker that makes the site installable as an app (a WebAPK
// on Android: its own icon, no browser badge). It caches one offline page
// and, for a few minutes, the pages the edge keeps (PAGES, below); every
// other request goes to the network as usual, and
// a page that cannot be reached at all shows the offline page instead of
// the browser's. It also shows notifications (below).
//
// And your own music kept on this device (Keep on this device, /play):
// the audio (AUDIO_CACHE), served from here with or without a network,
// byte ranges and all, and the player pages that play it with what they
// load (PLAYER_CACHE), shown when the network is not there.

const CACHE = 'offline-v1';
const AUDIO_CACHE = 'audio-v1';
const PLAYER_CACHE = 'player-v1';
// Kept across updates of this worker: deleting them would lose your offline music.
const KEEP = [CACHE, AUDIO_CACHE, PLAYER_CACHE];
const OFFLINE = '/offline.html';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.add(new Request(OFFLINE, { cache: 'reload' })))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (!KEEP.includes(key)) await caches.delete(key);
      // Lets page loads start while the worker wakes, so it costs no time.
      if (self.registration.navigationPreload) await self.registration.navigationPreload.enable();
      await self.clients.claim();
    })(),
  );
});

// Notifications (src/lib/nudge.ts): a song playing on Spotify that is in
// the library and not yet rated. One tag, so each new song replaces the
// last; renotify off, so a replacement updates the shade without buzzing.
self.addEventListener('push', (event) => {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch {}
  const { title = 'Music', body = '', icon, tag = 'rate-now', url = '/' } = message;
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: icon || '/icon-192.png',
      tag,
      data: { url },
      actions: tag === 'rate-now' && url.startsWith('/edit/rate/') ? [{ action: 'pause', title: 'Not today' }] : [],
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  if (event.action === 'pause') {
    event.waitUntil(
      fetch('/api/write/push', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'pause' }),
        credentials: 'same-origin',
      }).catch(() => {}),
    );
    return;
  }
  const url = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil(
    (async () => {
      // An open window of the app goes to the page; otherwise a new one opens.
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open = windows.find((w) => new URL(w.url).origin === self.location.origin);
      if (open) {
        await open.focus();
        return open.navigate(url).catch(() => self.clients.openWindow(url));
      }
      return self.clients.openWindow(url);
    })(),
  );
});

/** A kept audio file, whole or the range asked for (an audio element seeks by ranges). */
async function keptAudio(request) {
  const cache = await caches.open(AUDIO_CACHE);
  const kept = await cache.match(new URL(request.url).pathname);
  if (!kept) return null;
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
  if (!range || (!range[1] && !range[2])) return kept;
  const blob = await kept.blob();
  const size = blob.size;
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start >= size || end < start) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
  return new Response(blob.slice(start, end + 1), {
    status: 206,
    headers: {
      'content-type': kept.headers.get('content-type') || 'audio/mpeg',
      'content-range': `bytes ${start}-${end}/${size}`,
      'content-length': String(end - start + 1),
      'accept-ranges': 'bytes',
    },
  });
}

// Pages the site keeps (the edge's page cache, src/lib/page-cache.ts; they come
// with an Age header), kept on this device too, so opening one again (back,
// a tab, a link followed a second time) shows at once, with no network at all,
// while the network's copy is fetched behind it for next time. Only for a few
// minutes: older, or after anything is changed from this device (a rating, an
// edit: any write), or the theme, the network answers as before.
const PAGES = 'pages-v1';
const PAGE_FOR_MS = 10 * 60 * 1000;
const PAGES_KEPT = 60;
const AT = 'x-sw-kept-at';
const QUIET = ['/api/write/player', '/api/write/audio/played', '/api/write/audio/loudness', '/api/write/push', '/api/write/play-prefer', '/api/write/today'];
/** Counts writes from this device: a page fetched before one is not kept after it. */
let generation = 0;

function forgetPages() {
  generation++;
  return caches.delete(PAGES);
}

self.addEventListener('message', (event) => {
  if (event.data === 'forget-pages') event.waitUntil(forgetPages());
});

/** Keeps a page the edge kept, stamped with when, the oldest let go past PAGES_KEPT. */
async function keepPage(key, response, since) {
  const keepable =
    response &&
    response.ok &&
    !response.redirected &&
    response.headers.has('age') &&
    (response.headers.get('content-type') || '').includes('text/html');
  if (!keepable) {
    // Not read, so not held: the copy would otherwise wait in memory for the whole page.
    await response?.body?.cancel().catch(() => {});
    return;
  }
  const headers = new Headers(response.headers);
  headers.set(AT, String(Date.now()));
  const copy = new Response(await response.blob(), { status: response.status, statusText: response.statusText, headers });
  if (since !== generation) return;
  const cache = await caches.open(PAGES);
  await cache.put(key, copy);
  const keys = await cache.keys();
  for (const old of keys.slice(0, Math.max(0, keys.length - PAGES_KEPT))) await cache.delete(old);
}

/** A page kept here and young enough to show. */
async function keptPage(key) {
  const kept = await (await caches.open(PAGES)).match(key);
  if (!kept) return null;
  return Date.now() - Number(kept.headers.get(AT) || 0) < PAGE_FOR_MS ? kept : null;
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Anything changed from here: the kept pages may show it wrong, so they go.
  // Not the player's commands and listens, which change no page (QUIET_WRITES in page-cache.ts).
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    if (!QUIET.some((p) => url.pathname === p || url.pathname.startsWith(`${p}/`))) event.waitUntil(forgetPages());
    return;
  }
  if (request.method !== 'GET') return;

  // Your audio: kept on this device first (no data used, works anywhere), else the network.
  // A download (/manage/files/download) goes straight to the browser's downloads.
  if (url.pathname.startsWith('/audio/') && !url.searchParams.has('download')) {
    event.respondWith((async () => (await keptAudio(request)) || fetch(request))());
    return;
  }

  if (request.mode === 'navigate') {
    const key = url.pathname + url.search;
    const since = generation;
    // The network's answer, begun at once (navigation preload) and kept if the edge kept it.
    // Copied as it arrives, before the page or the browser reads it.
    const answer = (async () => {
      const page = (await event.preloadResponse) || (await fetch(request));
      return { page, copy: page.clone() };
    })();
    const network = answer.then((a) => a.page);
    network.catch(() => {});
    event.waitUntil(answer.then((a) => keepPage(key, a.copy, since)).catch(() => {}));
    event.respondWith(
      (async () => {
        // A reload asks for the network's copy, and gets it.
        const kept = request.cache === 'reload' ? null : await keptPage(key);
        if (kept) return kept;
        try {
          return await network;
        } catch {
          // No network: a kept player page, a page kept here however old, else the offline page (which lists them).
          return (
            (await (await caches.open(PLAYER_CACHE)).match(key)) ||
            (await (await caches.open(PAGES)).match(key)) ||
            (await caches.match(OFFLINE)) ||
            Response.error()
          );
        }
      })(),
    );
    return;
  }

  // What a kept player page loads (scripts, styles, covers): the network, else the kept copy.
  if (url.pathname.startsWith('/_astro/') || url.pathname.startsWith('/art/') || /\.(?:woff2?|svg|png)$/.test(url.pathname)) {
    event.respondWith(
      (async () => {
        try {
          return await fetch(request);
        } catch {
          return (await (await caches.open(PLAYER_CACHE)).match(request)) || Response.error();
        }
      })(),
    );
  }
});
