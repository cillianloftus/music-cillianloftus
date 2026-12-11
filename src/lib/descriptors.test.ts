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
  it('starts with two vocabularies to pick from, type and mood', async () => {
    expect(await descriptorNames('type')).toEqual(expect.arrayContaining(['concept album', 'storytelling', 'debut']));
    expect(await descriptorNames('mood')).toEqual(expect.arrayContaining(['melancholic', 'introspective', 'nocturnal']));
    expect(await descriptorNames('type')).not.toContain('melancholic');
  });

  it('keeps the two lists apart on an album', async () => {
    await setAlbumDescriptors('rg-a', 'type', 'concept album');
    await setAlbumDescriptors('rg-a', 'mood', 'melancholic, dreamy');
    await setAlbumDescriptors('rg-a', 'type', 'storytelling');
    expect((await albumDescriptors('rg-a')).map((d) => [d.facet, d.name])).toEqual([
      ['mood', 'melancholic'],
      ['mood', 'dreamy'],
      ['type', 'storytelling'],
    ]);
  });

  it('sets an album’s from a typed or pasted list, in order, the known spelled as known and the new added', async () => {
    expect(await setAlbumDescriptors('rg-a', 'type', 'Concept Album; storytelling\nCold-Weather')).toBe(true);
    expect(await names('rg-a')).toEqual(['concept album', 'storytelling', 'cold-weather']);
    expect(await descriptorNames('type')).toContain('cold-weather');
    // The same again changes nothing; a new order or fewer does.
    expect(await setAlbumDescriptors('rg-a', 'type', 'concept album, storytelling, cold-weather')).toBe(false);
    expect(await setAlbumDescriptors('rg-a', 'type', 'storytelling')).toBe(true);
    expect(await names('rg-a')).toEqual(['storytelling']);
    expect(await setAlbumDescriptors('rg-a', 'type', '')).toBe(true);
    expect(await names('rg-a')).toEqual([]);
  });

  it('lists the albums carrying one', async () => {
    await setAlbumDescriptors('rg-a', 'type', 'concept album');
    await setAlbumDescriptors('rg-b', 'type', 'concept album, debut');
    const id = (await albumDescriptors('rg-b'))[0]!.id;
    expect((await descriptorDetail(id))!.albumIds.sort()).toEqual(['rg-a', 'rg-b']);
    expect(await descriptorDetail('nope')).toBeNull();
  });
});
