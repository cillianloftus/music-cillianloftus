import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { migratedDb, seedLibrary } from '../test/db';
import { apart, isApart, setApart, withoutApart } from './apart';
import { ratingQueue } from './queue';

// Fixture (src/test/db.ts): Yolanda (art-y) made album rg-c and track c1;
// her album leads the owner's queue, and c1 (gut 9.5) is in it to examine.

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
});

const version = () => (db.prepare(`SELECT value FROM app_setting WHERE key = 'library_version'`).get() as { value: string } | undefined)?.value;

describe('set apart', () => {
  it('covers the artist, their albums and their songs', async () => {
    await setApart('art-y', true);
    const a = await apart();
    expect([...a.artists]).toEqual(['art-y']);
    expect(a.albums.has('rg-c')).toBe(true);
    expect(a.recordings.has('c1')).toBe(true);
    expect(a.albums.has('rg-a')).toBe(false);
    expect(await isApart('recording', 'c1')).toBe(true);
    expect(await withoutApart([{ id: 'rg-a' }, { id: 'rg-c' }], 'release_group', (x) => x.id)).toEqual([{ id: 'rg-a' }]);
  });

  it('is never offered for rating, and comes back when brought back', async () => {
    const before = (await ratingQueue('u-owner')).map((e) => e.entity_id);
    expect(before).toEqual(expect.arrayContaining(['rg-c', 'c1']));
    await setApart('art-y', true);
    const during = (await ratingQueue('u-owner')).map((e) => e.entity_id);
    expect(during).not.toContain('rg-c');
    expect(during).not.toContain('c1');
    expect(during.length).toBe(before.length - 2);
    await setApart('art-y', false);
    expect((await ratingQueue('u-owner')).map((e) => e.entity_id)).toEqual(before);
  });

  it('moves the library version both ways, so kept pages are worked out again', async () => {
    const start = Number(version() ?? 0);
    await setApart('art-y', true);
    expect(Number(version())).toBe(start + 1);
    await setApart('art-y', true);
    expect(Number(version())).toBe(start + 1);
    await setApart('art-y', false);
    expect(Number(version())).toBe(start + 2);
  });
});
