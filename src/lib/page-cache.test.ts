import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { insert, migratedDb, seedLibrary } from '../test/db';
import {
  bumpWrites,
  currentStamp,
  DIRTY_KEPT,
  fingerprint,
  FRESH_MS,
  forgetStamp,
  isCacheablePage,
  isKeepable,
  isStale,
  movesPages,
  pageKey,
  pagesToWarm,
  RENDERED_HEADER,
  siteStamp,
  siteStamps,
  STAMP_HEADER,
  verdict,
  WRITES_HEADER,
} from './page-cache';
import { pagesTouched } from './touched';

describe('isCacheablePage', () => {
  it('keeps the public pages that show the library', () => {
    for (const path of ['/', '/artists', '/diary', '/insights', '/artist/abc', '/album/abc', '/track/abc', '/genre/abc', '/year/2026', '/playlist/abc']) {
      expect(isCacheablePage(path), path).toBe(true);
    }
  });

  it('never keeps tools, APIs, files or partials', () => {
    for (const path of ['/manage', '/queue', '/query', '/search', '/edit/rate/recording/x', '/api/write/rate', '/artist/abc/elsewhere', '/playlist/abc/cover.jpg', '/art/release/x/250.jpg']) {
      expect(isCacheablePage(path), path).toBe(false);
    }
  });
});

describe('pageKey', () => {
  const url = new URL('https://music.example/artists?sort=name');
  it('differs by viewer and theme, not the site’s state, and keeps the page’s own query', () => {
    const base = pageKey(url, null, undefined).url;
    expect(base).toContain('sort=name');
    expect(pageKey(url, 'u-owner', undefined).url).not.toBe(base);
    expect(pageKey(url, null, 'light').url).not.toBe(base);
    expect(pageKey(url, null, undefined).url).toBe(base);
  });
});

describe('isKeepable', () => {
  const html = { 'Content-Type': 'text/html; charset=utf-8' };
  it('keeps a whole page and nothing that sets a cookie or failed', () => {
    expect(isKeepable(new Response('<p>', { headers: html }))).toBe(true);
    expect(isKeepable(new Response('<p>', { status: 404, headers: html }))).toBe(false);
    expect(isKeepable(new Response('{}', { headers: { 'Content-Type': 'application/json' } }))).toBe(false);
    expect(isKeepable(new Response('<p>', { headers: { ...html, 'Set-Cookie': 'theme=light' } }))).toBe(false);
  });
});

describe('fingerprint', () => {
  it('is stable and short', () => {
    expect(fingerprint('abc')).toBe(fingerprint('abc'));
    expect(fingerprint('abc')).not.toBe(fingerprint('abd'));
    expect(fingerprint('x'.repeat(10_000)).length).toBeLessThan(8);
  });
});

describe('siteStamp', () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = migratedDb();
    seedLibrary(db);
    (env as { DB: D1Database }).DB = d1(db);
    forgetStamp();
  });

  const changes: Array<[string, () => void]> = [
    ['anyone’s rating', () => insert(db, 'rating', [{ id: 'n', user_id: 'u-friend', entity_type: 'recording', entity_id: 'a1', depth: 'gut', gut_score: 3, rated_at: '2026-02-01T00:00:00.000Z' }])],
    ['a genre renamed', () => db.exec(`UPDATE genre SET name = 'Indie pop' WHERE id = 'g-indie'`)],
    ['a genre filed under a further parent', () => insert(db, 'genre_extra_parent', [{ genre_id: 'g-indie', parent_id: 'g-rock' }])],
    ['a new picture', () => {
      insert(db, 'artist_image', [{ id: 'i1', artist_id: 'art-x', key: 'art/artist/art-x/1.jpg', source: 'manual', position: 0 }]);
    }],
    ['a cover found', () => db.exec(`UPDATE release SET art_key = 'art/release/r-a/c.jpg' WHERE id = 'r-a'`)],
  ];
  for (const [what, change] of changes) {
    it(`moves with ${what}`, async () => {
      const before = await siteStamp();
      change();
      expect(await siteStamp()).not.toBe(before);
    });
  }

  it('is remembered briefly, and forgotten after a write', async () => {
    const first = await currentStamp(1_000);
    insert(db, 'rating', [{ id: 'n2', user_id: 'u-owner', entity_type: 'recording', entity_id: 'a1', depth: 'gut', gut_score: 3, rated_at: '2026-02-01T00:00:00.000Z' }]);
    expect(await currentStamp(5_000)).toBe(first); // within the moment
    forgetStamp();
    expect(await currentStamp(6_000)).not.toBe(first);
  });
});

describe('two stamps', () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = migratedDb();
    seedLibrary(db);
    (env as { DB: D1Database }).DB = d1(db);
    forgetStamp();
  });

  it('a write counts, and remembers the pages it touched; what the background changes moves only the full stamp', async () => {
    const before = await siteStamps();
    db.exec(`UPDATE release SET art_key = 'art/release/r-a/c.jpg' WHERE id = 'r-a'`);
    const imported = await siteStamps();
    expect(imported.writes).toBe(before.writes);
    expect(imported.full).not.toBe(before.full);
    await bumpWrites(['/album/rg-a']);
    await bumpWrites(['/track/a1', '/']);
    const written = await siteStamps();
    expect(written.writes).toBe(before.writes + 2);
    expect(written.dirty.slice(-2).map((e) => e.p)).toEqual([['/album/rg-a'], ['/track/a1', '/']]);
    expect(written.full).not.toBe(imported.full);
  });

  it('keeps only the last DIRTY_KEPT writes’ pages', async () => {
    for (let i = 0; i < DIRTY_KEPT + 5; i++) await bumpWrites([`/track/t${i}`]);
    const { dirty, writes } = await siteStamps();
    expect(dirty).toHaveLength(DIRTY_KEPT);
    expect(dirty.at(-1)!.v).toBe(writes);
  });
});

describe('verdict', () => {
  const kept = (writes: number | null, full = 's', at = 1_000) =>
    new Response('<p>', { headers: { [STAMP_HEADER]: full, [RENDERED_HEADER]: String(at), ...(writes == null ? {} : { [WRITES_HEADER]: String(writes) }) } });
  const stamps = (writes: number, dirty: { v: number; p: string[] }[], full = 's') => ({ writes, dirty, full });

  it('serves a page kept at the same state as it is', () => {
    expect(verdict(kept(5), stamps(5, []), '/album/x', 2_000)).toBe('fresh');
  });

  it('renders now a page a write since has touched, itself or as the page above it', () => {
    const s = stamps(7, [{ v: 6, p: ['/track/a'] }, { v: 7, p: ['/artist/x'] }]);
    expect(verdict(kept(5), s, '/track/a', 2_000)).toBe('dirty');
    expect(verdict(kept(5), s, '/artist/x/tracks', 2_000)).toBe('dirty');
    expect(verdict(kept(6), s, '/track/a', 2_000)).toBe('stale'); // touched before it was kept
  });

  it('serves any other page as kept and refreshes it behind', () => {
    expect(verdict(kept(5), stamps(6, [{ v: 6, p: ['/track/a'] }]), '/genre/rock', 2_000)).toBe('stale');
    expect(verdict(kept(5), stamps(6, [{ v: 6, p: ['/track/a'] }]), '/track/ab', 2_000)).toBe('stale');
  });

  it('renders every page after a write that marks them all', () => {
    expect(verdict(kept(5), stamps(6, [{ v: 6, p: ['*'] }]), '/genre/rock', 2_000)).toBe('dirty');
  });

  it('renders now when the writes since are no longer all remembered, or the page carries no count', () => {
    expect(verdict(kept(1), stamps(9, [{ v: 9, p: ['/track/a'] }]), '/genre/rock', 2_000)).toBe('dirty');
    expect(verdict(kept(null), stamps(9, []), '/genre/rock', 2_000)).toBe('dirty');
  });

  it('refreshes behind a page whose full stamp moved or that is old, with no write since', () => {
    expect(verdict(kept(5, 's'), stamps(5, [], 't'), '/x', 2_000)).toBe('stale');
    expect(verdict(kept(5, 's', 1_000), stamps(5, []), '/x', 1_000 + FRESH_MS + 1)).toBe('stale');
  });
});

describe('isStale', () => {
  const kept = (stamp: string, at: number) => new Response('<p>', { headers: { [STAMP_HEADER]: stamp, [RENDERED_HEADER]: String(at) } });
  it('is fresh at the same stamp within a quarter of an hour', () => {
    expect(isStale(kept('s', 1_000), 's', 1_000 + FRESH_MS - 1)).toBe(false);
  });
  it('is stale at another stamp, after a quarter of an hour, or with no stamp', () => {
    expect(isStale(kept('s', 1_000), 't', 2_000)).toBe(true);
    expect(isStale(kept('s', 1_000), 's', 1_000 + FRESH_MS + 1)).toBe(true);
    expect(isStale(new Response('<p>'), 's', 2_000)).toBe(true);
  });
});

describe('pagesToWarm', () => {
  it('the page the write came from first, then an album, the song, home; never every page; at most three', () => {
    const touched = ['/', '/home', '/artist/x', '/track/t', '/album/a', '/genre/g'];
    expect(pagesToWarm(touched, '/genre/g')).toEqual(['/genre/g', '/album/a', '/track/t']);
    expect(pagesToWarm(['*'], null)).toEqual([]);
    expect(pagesToWarm(['/', '/home', '/artist/x'], null)).toEqual(['/']);
  });
});

describe('pagesTouched', () => {
  const song = '0b6f7c2e-1d1a-4c55-9a77-2f4f1b0e9c11';
  beforeEach(() => {
    const db = migratedDb();
    seedLibrary(db);
    (env as { DB: D1Database }).DB = d1(db);
    insert(db, 'recording', [{ id: song, title: 'New Song', source: 'manual' }]);
    insert(db, 'track', [{ id: 't-new', release_id: 'r-a', recording_id: song, position: 9 }]);
    insert(db, 'artist_credit', [{ id: 'c-new', entity_type: 'recording', entity_id: song, artist_id: 'art-x', role: 'primary', position: 1 }]);
  });
  const site = 'https://music.example';

  it('a rating: the song, its albums and artists, home, and the page it was made on', async () => {
    const pages = await pagesTouched(new URL(`${site}/api/write/rating`), `entity_type=recording&entity_id=${song}&gut=8`, `${site}/genre/g-indie`);
    expect(pages.sort()).toEqual(['/', '/album/rg-a', '/artist/art-x', '/genre/g-indie', '/home', `/track/${song}`].sort());
  });

  it('an edit names its thing in the address or the page it came from', async () => {
    expect(await pagesTouched(new URL(`${site}/api/write/lyrics`), '{}', `${site}/track/${song}`)).toContain(`/track/${song}`);
    // A page that is never kept (a form) adds nothing itself.
    expect(await pagesTouched(new URL(`${site}/api/write/album/edit`), '', `${site}/edit/album/x`)).toEqual([]);
  });

  it('weights, merges and the genre tree mark every page', async () => {
    for (const path of ['/api/write/weights', '/api/write/review', '/api/write/genre']) {
      expect(await pagesTouched(new URL(site + path), '', null), path).toEqual(['*']);
    }
  });
});

describe('movesPages', () => {
  it('the player, listens and settings do not; everything else does', () => {
    for (const path of ['/api/write/player', '/api/write/audio/played', '/api/write/audio/loudness', '/api/write/push', '/api/write/play-prefer']) {
      expect(movesPages(path), path).toBe(false);
    }
    for (const path of ['/api/write/rating', '/api/write/audio/upload', '/api/write/import', '/api/quick', '/api/write/players']) {
      expect(movesPages(path), path).toBe(true);
    }
  });
});
