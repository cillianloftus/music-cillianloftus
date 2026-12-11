import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { migratedDb, seedLibrary } from '../test/db';
import { fillAlbumDescriptors, namesFrom } from './descriptor-sources';
import { albumDescriptors, setAlbumDescriptors } from './descriptors';
import type { MbReleaseGroup } from './musicbrainz/types';

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
  db.exec(`UPDATE release_group SET mbid = 'mb-a' WHERE id = 'rg-a'`);
});

const group = (tags: string[], wikidata?: string): MbReleaseGroup =>
  ({
    id: 'mb-a',
    title: 'Album A',
    'primary-type': 'Album',
    'secondary-types': [],
    'first-release-date': '2015',
    genres: [{ name: 'experimental', count: 3 }],
    tags: tags.map((name) => ({ name, count: 1 })),
    relations: wikidata ? [{ type: 'wikidata', url: { resource: `https://www.wikidata.org/wiki/${wikidata}` } }] : [],
  }) as MbReleaseGroup;

// Wikidata: the album is an instance of "concept album" and "studio album".
const wikidata = (async (url: string) =>
  String(url).includes('EntityData')
    ? Response.json({ entities: { Q1: { claims: { P31: [{ mainsnak: { datavalue: { value: { id: 'Q10' } } } }, { mainsnak: { datavalue: { value: { id: 'Q11' } } } }] } } } })
    : Response.json({ entities: { Q10: { labels: { en: { value: 'concept album' } } }, Q11: { labels: { en: { value: 'studio album' } } } } })) as typeof fetch;

const names = async () => (await albumDescriptors('rg-a')).map((d) => `${d.facet}:${d.name}`).sort();

describe('namesFrom', () => {
  it('takes what means a type or a mood, by name or alias, and never a genre', () => {
    const vocabulary = new Map([
      ['concept album', 'type' as const],
      ['melancholic', 'mood' as const],
      ['experimental', 'type' as const],
    ]);
    expect(namesFrom(['Concept Album', 'melancholy', 'hip hop', 'experimental', 'seen live', 'Night'], vocabulary, new Set(['experimental']))).toEqual([
      ['concept album', 'type'],
      ['melancholic', 'mood'],
      ['nocturnal', 'mood'],
    ]);
  });
});

describe('fillAlbumDescriptors', () => {
  it('adds what MusicBrainz tags and Wikidata say, beside what was set by hand', async () => {
    await setAlbumDescriptors('rg-a', 'type', 'debut');
    const added = await fillAlbumDescriptors('rg-a', { group: async () => group(['melancholy', 'dark', 'hip hop'], 'Q1'), fetcher: wikidata });
    expect(added).toBe(3);
    expect(await names()).toEqual(['mood:dark', 'mood:melancholic', 'type:concept album', 'type:debut']);
    expect(db.prepare(`SELECT source FROM album_descriptor a JOIN descriptor d ON d.id = a.descriptor_id WHERE d.name = 'debut'`).get()).toEqual({ source: 'manual' });
  });

  it('never puts back what was taken off by hand', async () => {
    await fillAlbumDescriptors('rg-a', { group: async () => group(['melancholy', 'dark']) });
    await setAlbumDescriptors('rg-a', 'mood', 'melancholic');
    expect(await fillAlbumDescriptors('rg-a', { group: async () => group(['melancholy', 'dark']) })).toBe(0);
    expect(await names()).toEqual(['mood:melancholic']);
  });

  it('notes the album as looked at, even when there was nothing', async () => {
    expect(await fillAlbumDescriptors('rg-a', { group: async () => group(['seen live']) })).toBe(0);
    expect(db.prepare(`SELECT count(*) AS n FROM album_descriptor_check WHERE release_group_id = 'rg-a'`).get()).toEqual({ n: 1 });
  });
});
