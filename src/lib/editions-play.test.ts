import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { migratedDb, seedLibrary } from '../test/db';
import { setListenEdition } from './editions';
import { playQueue } from './play-queue';
import { kindOf } from './release-images';

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
  // Album A's deluxe edition as Side B is: its new song first (disc 1), then the original (disc 2).
  db.exec(`UPDATE track SET disc = 2 WHERE release_id = 'r-a-deluxe' AND recording_id <> 'a4'`);
  db.exec(`UPDATE track SET disc = 1, position = 1 WHERE release_id = 'r-a-deluxe' AND recording_id = 'a4'`);
  // Every song on Spotify, so each can be queued.
  db.exec(`UPDATE recording SET spotify_id = substr(id || 'xxxxxxxxxxxxxxxxxxxxxx', 1, 22)`);
});

const ids = async (params: Record<string, string>) =>
  (await playQueue(new URLSearchParams(params), { spotify: true })).queue.map((t) => t.recordingId);
const yours = () => db.prepare(`SELECT listen_release_id AS id FROM release_group WHERE id = 'rg-a'`).get();

describe('your edition', () => {
  it('is one of the album’s editions, and the standard means none', async () => {
    expect(await setListenEdition('rg-a', 'r-b')).toBe(false);
    expect(await setListenEdition('rg-a', 'r-a-deluxe')).toBe(true);
    expect(yours()).toEqual({ id: 'r-a-deluxe' });
    expect(await setListenEdition('rg-a', 'r-a')).toBe(true);
    expect(yours()).toEqual({ id: null });
  });
});

describe('playing editions', () => {
  it('plays an edition as it runs, disc by disc', async () => {
    expect(await ids({ edition: 'r-a-deluxe' })).toEqual(['a4', 'a1', 'a2', 'a3']);
  });

  it('plays the album as the standard, then other editions’ songs, until you choose an edition', async () => {
    expect(await ids({ album: 'rg-a' })).toEqual(['a1', 'a2', 'a3', 'a4']);
    await setListenEdition('rg-a', 'r-a-deluxe');
    expect(await ids({ album: 'rg-a' })).toEqual(['a4', 'a1', 'a2', 'a3']);
  });

  it('plays a song from your edition, from that song on', async () => {
    await setListenEdition('rg-a', 'r-a-deluxe');
    const { queue, start } = await playQueue(new URLSearchParams({ track: 'a2' }), { spotify: true });
    expect(queue.map((t) => t.recordingId)).toEqual(['a4', 'a1', 'a2', 'a3']);
    expect(start).toBe(2);
  });
});

describe('kindOf', () => {
  it.each([
    [['Back'], 'back'],
    [['Booklet'], 'booklet'],
    [['Medium'], 'medium'],
    [['Tray'], 'tray'],
    [['Spine'], 'spine'],
    [['Liner'], 'booklet'],
    [['Front'], null],
    [['Front', 'Booklet'], null],
    [['Raw/Unedited'], null],
    [['Sticker'], null],
    [[], null],
  ] as const)('%j is %s', (types, kind) => expect(kindOf([...types])).toBe(kind));
});

describe('storeArchiveImages', () => {
  it('keeps the back and booklet, never the front, and never twice', async () => {
    const { storeArchiveImages, releaseImages } = await import('./release-images');
    const put = new Map<string, number>();
    (env as unknown as { ASSET_STORE: unknown }).ASSET_STORE = { put: async (key: string) => void put.set(key, 1) };
    const listing = {
      images: [
        { id: 1, types: ['Front'], front: true, image: 'https://x/1.jpg', thumbnails: { '250': 'https://x/1-250.jpg' } },
        { id: 2, types: ['Back'], front: false, image: 'https://x/2.jpg', thumbnails: { '250': 'https://x/2-250.jpg', '500': 'https://x/2-500.jpg', '1200': 'https://x/2-1200.jpg' } },
        { id: 3, types: ['Booklet'], front: false, comment: 'Page 2', image: 'https://x/3.jpg', thumbnails: { '250': 'https://x/3-250.jpg' } },
        { id: 4, types: ['Sticker'], front: false, image: 'https://x/4.jpg', thumbnails: { '250': 'https://x/4-250.jpg' } },
      ],
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) =>
      String(url).startsWith('https://coverartarchive.org/') ? Response.json(listing) : new Response(new Uint8Array([0xff, 0xd8, 0xff, 1]))) as typeof fetch;
    try {
      expect(await storeArchiveImages('r-a', 'mbid-a')).toBe(2);
      expect((await releaseImages('r-a')).map((i) => [i.kind, i.comment])).toEqual([
        ['back', null],
        ['booklet', 'Page 2'],
      ]);
      // Each stored at every size: three for the back, three (from its one) for the booklet.
      expect(put.size).toBe(6);
      expect(await storeArchiveImages('r-a', 'mbid-a')).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
