import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { migratedDb, seedLibrary } from '../test/db';
import { fillGenreAbout } from './genre-about';

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
});

// Wikidata knows "pop" as "pop music" and "indie pop" by its own name; rock has no article.
const fetcher = (async (url: string | URL) => {
  const u = String(url);
  if (u.includes('query.wikidata.org')) {
    return Response.json({
      results: {
        bindings: [
          { name: { value: 'pop music' }, genre: { value: 'http://www.wikidata.org/entity/Q37073' }, title: { value: 'Pop music' } },
          { name: { value: 'indie pop' }, genre: { value: 'http://www.wikidata.org/entity/Q1097579' }, title: { value: 'Indie pop' } },
        ],
      },
    });
  }
  const title = decodeURIComponent(u.split('/summary/')[1] ?? '');
  return Response.json({ type: 'standard', extract: `${title.replace(/_/g, ' ')} is a genre.`, content_urls: { desktop: { page: `https://en.wikipedia.org/wiki/${title}` } } });
}) as typeof fetch;

const about = (id: string) => db.prepare(`SELECT wikidata_id, description, description_url FROM genre WHERE id = ?`).get(id);

describe('what a genre is', () => {
  it('comes from its Wikipedia article, found through Wikidata, "pop" as "pop music"', async () => {
    expect(await fillGenreAbout({ fetcher })).toMatchObject({ described: 2, asked: 4, left: 0 });
    expect(about('g-pop')).toEqual({ wikidata_id: 'Q37073', description: 'Pop music is a genre.', description_url: 'https://en.wikipedia.org/wiki/Pop_music' });
    expect(about('g-indie')).toMatchObject({ description: 'Indie pop is a genre.' });
    expect(about('g-rock')).toMatchObject({ description: null });
  });

  it('is asked once, and never written over one set by hand', async () => {
    db.prepare(`UPDATE genre SET description = 'Mine.' WHERE id = 'g-indie'`).run();
    await fillGenreAbout({ fetcher });
    expect(about('g-indie')).toMatchObject({ description: 'Mine.' });
    expect(await fillGenreAbout({ fetcher })).toMatchObject({ asked: 0 });
  });
});
