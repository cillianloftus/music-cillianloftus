import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { migratedDb, seedLibrary } from '../test/db';
import { albumDescriptors, descriptorDetail, descriptorNames, setAlbumDescriptors } from './descriptors';

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
});

const names = async (album: string) => (await albumDescriptors(album)).map((d) => d.name);

describe('descriptors', () => {
  it('starts with a vocabulary to pick from', async () => {
    expect(await descriptorNames()).toEqual(expect.arrayContaining(['concept album', 'melancholic', 'introspective']));
  });

  it('sets an album’s from a typed or pasted list, in order, the known spelled as known and the new added', async () => {
    expect(await setAlbumDescriptors('rg-a', 'Concept Album; melancholic\nCold-Weather')).toBe(true);
    expect(await names('rg-a')).toEqual(['concept album', 'melancholic', 'cold-weather']);
    expect(await descriptorNames()).toContain('cold-weather');
    // The same again changes nothing; a new order or fewer does.
    expect(await setAlbumDescriptors('rg-a', 'concept album, melancholic, cold-weather')).toBe(false);
    expect(await setAlbumDescriptors('rg-a', 'melancholic')).toBe(true);
    expect(await names('rg-a')).toEqual(['melancholic']);
    expect(await setAlbumDescriptors('rg-a', '')).toBe(true);
    expect(await names('rg-a')).toEqual([]);
  });

  it('lists the albums carrying one', async () => {
    await setAlbumDescriptors('rg-a', 'concept album');
    await setAlbumDescriptors('rg-b', 'concept album, dark');
    const id = (await albumDescriptors('rg-b'))[0]!.id;
    expect((await descriptorDetail(id))!.albumIds.sort()).toEqual(['rg-a', 'rg-b']);
    expect(await descriptorDetail('nope')).toBeNull();
  });
});
