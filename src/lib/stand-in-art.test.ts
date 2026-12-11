import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { migratedDb, seedLibrary } from '../test/db';
import { fillStandInArt, isStandInKey, standInKeyFor } from './stand-in-art';

let db: DatabaseSync;
const stored = new Map<string, string>();

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
  stored.clear();
  (env as unknown as { ASSET_STORE: unknown }).ASSET_STORE = {
    get: async (key: string) => (stored.has(key) ? { arrayBuffer: async () => new TextEncoder().encode(stored.get(key)!).buffer, body: null } : null),
    put: async (key: string, body: ArrayBuffer) => void stored.set(key, new TextDecoder().decode(body)),
  };
  // Resizing not to be had (the free allowance ran out, 28 Nov): the picture as it is.
  (env as unknown as { IMAGES: unknown }).IMAGES = {
    input: () => {
      throw new Error('no resizing');
    },
  };
  // Album C (Yolanda) has c1, a version of a1 on Album A, which has a cover.
  db.prepare(`UPDATE release SET art_key = 'art/release/r-a/abc123' WHERE id = 'r-a'`).run();
  for (const s of [250, 500, 1200]) stored.set(`art/release/r-a/abc123/${s}.jpg`, `album-a-${s}`);
  db.prepare(`INSERT INTO artist_image (id, artist_id, key, source, position) VALUES ('i1', 'art-y', 'art/artist/art-y/0011223344556677.jpg', 'manual', 0)`).run();
  stored.set('art/artist/art-y/0011223344556677.jpg', 'yolanda');
});

const artOf = (release: string) => (db.prepare(`SELECT art_key FROM release WHERE id = ?`).get(release) as { art_key: string | null }).art_key;

describe('a cover for what has none', () => {
  it('is known by its key, and never mistaken for a real one', () => {
    expect(isStandInKey(standInKeyFor('r-c', 'version'))).toBe(true);
    expect(isStandInKey(standInKeyFor('r-c', 'artist'))).toBe(true);
    expect(isStandInKey('art/release/r-c/miz3k2a1')).toBe(false);
    expect(isStandInKey(null)).toBe(false);
  });

  it('for a demo, is the released version’s cover', async () => {
    db.prepare(`INSERT INTO album_demo (release_group_id) VALUES ('rg-c')`).run();
    expect(await fillStandInArt({ albumIds: ['rg-c'] })).toMatchObject({ fromVersion: 1, fromArtist: 0 });
    const key = artOf('r-c')!;
    expect(key).toMatch(/^art\/release\/r-c\/sv/);
    expect(stored.get(`${key}/500.jpg`)).toBe('album-a-500');
  });

  it('otherwise is the artist’s picture, and a demo moves to its version’s cover once there is one', async () => {
    expect(await fillStandInArt({ albumIds: ['rg-c'] })).toMatchObject({ fromVersion: 0, fromArtist: 1 });
    expect(artOf('r-c')).toMatch(/\/sa/);
    expect(stored.get(`${artOf('r-c')}/250.jpg`)).toBe('yolanda');
    // Not a demo: it stays on the picture.
    expect(await fillStandInArt({ albumIds: ['rg-c'] })).toMatchObject({ fromVersion: 0, fromArtist: 0 });
    db.prepare(`INSERT INTO album_demo (release_group_id) VALUES ('rg-c')`).run();
    expect(await fillStandInArt({ albumIds: ['rg-c'] })).toMatchObject({ fromVersion: 1 });
    expect(artOf('r-c')).toMatch(/\/sv/);
  });

  it('never covers a real cover', async () => {
    await fillStandInArt();
    expect(artOf('r-a')).toBe('art/release/r-a/abc123');
  });
});
