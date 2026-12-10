import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { insert, migratedDb, seedLibrary } from '../test/db';
import { dismissNewRelease, importNewReleases, lookForNewReleases, newOnes, sinceFor, titleToMatch, waitingReleases } from './new-releases';
import type { Getter } from './spotify/album';

// Fixture (src/test/db.ts): Xavier (art-x) made Album A and Album B, and has rated songs.

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
  db.exec(`UPDATE artist SET spotify_id = 'sp-xavier' WHERE id = 'art-x'`);
  // Enough rated songs to be watched.
  db.exec(`UPDATE release_group SET spotify_id = 'sp-album-a' WHERE id = 'rg-a'`);
});

const today = new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const album = (id: string, name: string, release_date: string, album_type: 'album' | 'single' = 'album', total_tracks = 12) => ({ id, name, album_type, release_date, total_tracks, images: [{ url: `https://i/${id}`, width: 300 }] });

describe('newOnes', () => {
  const held = { spotify: new Set(['sp-old']), titles: new Set([titleToMatch('Album B')]) };
  it('keeps recent releases the library lacks, nothing older, held, upcoming, remixed or twice', () => {
    const found = newOnes(
      [
        album('sp-new', 'Brand New', daysAgo(3)),
        album('sp-new-clean', 'Brand New', daysAgo(3)),
        album('sp-old', 'Held by link', daysAgo(10)),
        album('sp-b-deluxe', 'Album B (Deluxe Edition)', daysAgo(5)),
        album('sp-ancient', 'Long ago', daysAgo(400)),
        album('sp-soon', 'Next month', daysAgo(-20)),
        album('sp-remix', 'Song (Honey Dijon Remix)', daysAgo(2), 'single', 1),
        album('sp-single', 'Fresh Single', daysAgo(1), 'single', 1),
        { ...album('sp-year', 'Year only', '2026'), release_date_precision: 'year' as const },
      ],
      held,
      today,
    );
    expect(found.map((a) => a.id)).toEqual(['sp-new', 'sp-single']);
  });

  it('matches titles whatever the edition or punctuation', () => {
    expect(titleToMatch('Album B (Deluxe Edition)')).toBe(titleToMatch('album b'));
    expect(titleToMatch('Recovery - Deluxe')).toBe('recovery');
  });
});

describe('the nightly look and what it offers', () => {
  const spotify = (albums: ReturnType<typeof album>[]): Getter =>
    ({ get: async (path: string) => ({ items: albums.filter((a) => (path.includes('include_groups=single') ? a.album_type === 'single' : a.album_type === 'album')) }) }) as unknown as Getter;

  it('finds a new album by a watched artist, offers it once, and imports it as one batch', async () => {
    const client = spotify([album('sp-album-a', 'Album A', daysAgo(1)), album('sp-fresh', 'The Fresh One', daysAgo(2))]);
    expect(await lookForNewReleases({ client })).toMatchObject({ looked: 1, found: 1 });
    expect(await lookForNewReleases({ client })).toMatchObject({ looked: 1, found: 0 });
    const waiting = await waitingReleases();
    expect(waiting.map((w) => [w.title, w.artist, w.kind])).toEqual([['The Fresh One', 'Xavier', 'album']]);
    expect(await importNewReleases()).toEqual({ queued: 1 });
    expect(await waitingReleases()).toEqual([]);
    expect(db.prepare(`SELECT count(*) AS n FROM job WHERE kind = 'import_release'`).get()).toEqual({ n: 1 });
  });

  it('drops one turned down, and one the library has got some other way', async () => {
    insert(db, 'new_release', [
      { spotify_id: 'sp-1', artist_id: 'art-x', title: 'One', kind: 'album', release_date: daysAgo(1) },
      { spotify_id: 'sp-2', artist_id: 'art-x', title: 'Two', kind: 'single', release_date: daysAgo(2) },
    ]);
    await dismissNewRelease('sp-1');
    db.exec(`UPDATE release_group SET spotify_id = 'sp-2' WHERE id = 'rg-b'`);
    expect(await waitingReleases()).toEqual([]);
  });
});

describe('a long gap between looks', () => {
  it('reaches back to the last look, however long ago, and 90 days the first time', () => {
    expect(sinceFor(null, '2026-12-10')).toBe('2026-09-11');
    expect(sinceFor('2026-12-01T04:00:00Z', '2026-12-10')).toBe('2026-09-11');
    expect(sinceFor('2026-05-01T04:00:00Z', '2026-12-10')).toBe('2026-04-17');
  });

  it('finds everything since a look months ago, page after page', async () => {
    // Last looked at 200 days ago; 25 releases since, newest first, ten to a page.
    db.exec(`INSERT INTO artist_release_check (artist_id, checked_at) VALUES ('art-x', '${new Date(Date.now() - 200 * 86_400_000).toISOString()}')`);
    const albums = Array.from({ length: 25 }, (_, i) => album(`sp-${i}`, `Record ${i}`, daysAgo(5 + i * 6)));
    const pages: string[] = [];
    const client = {
      get: async (path: string) => {
        pages.push(path);
        const offset = Number(/offset=(\d+)/.exec(path)?.[1] ?? 0);
        const group = path.includes('include_groups=single') ? [] : albums;
        const items = group.slice(offset, offset + 10);
        return { items, next: offset + 10 < group.length ? 'more' : null };
      },
    } as unknown as Getter;
    expect(await lookForNewReleases({ client })).toMatchObject({ looked: 1, found: 25 });
    expect(pages.filter((p) => p.includes('include_groups=album')).length).toBe(3);
  });
});
