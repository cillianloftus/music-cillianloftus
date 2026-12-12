import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { insert, migratedDb, seedLibrary } from '../test/db';
import { albumArtistRows, albumGenreWeights, albumTagRows, artistGenreCounts } from './album-genres';

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
});

const tag = (entity_id: string, genre_id: string, source: string, weight: number) => ({ entity_type: 'release_group', entity_id, genre_id, source, weight });

describe('album genres in code', () => {
  it('agrees with v_release_group_genre', async () => {
    db.exec(`DELETE FROM genre_tag`);
    insert(db, 'genre_tag', [
      // A: hand-set tags win over everything imported.
      tag('rg-a', 'g-rock', 'manual', 1),
      tag('rg-a', 'g-pop', 'musicbrainz', 1),
      // ...even when an import gives the hand-set genre more weight: then neither counts, as in the view.
      tag('rg-a', 'g-indie', 'manual', 0.4),
      tag('rg-a', 'g-indie', 'discogs', 0.9),
      // B: no hand-set tags. The same genre from two sources: the heavier wins; a tie goes to the source first in order.
      tag('rg-b', 'g-pop', 'musicbrainz', 0.5),
      tag('rg-b', 'g-pop', 'discogs', 0.8),
      tag('rg-b', 'g-rock', 'musicbrainz', 0.6),
      tag('rg-b', 'g-rock', 'discogs', 0.6),
      tag('rg-b', 'g-bedroom', 'derived', 0.45),
      // C: one tag.
      tag('rg-c', 'g-rock', 'musicbrainz', 1),
    ]);
    const view: Record<string, Record<string, number>> = {};
    for (const r of db.prepare(`SELECT release_group_id AS a, genre_id AS g, weight AS w FROM v_release_group_genre`).all() as { a: string; g: string; w: number }[]) {
      (view[r.a] ??= {})[r.g] = r.w;
    }
    expect(albumGenreWeights(await albumTagRows())).toEqual(view);
    expect(view['rg-b']).toEqual({ 'g-pop': 0.8, 'g-rock': 0.6, 'g-bedroom': 0.45 });
  });

  it('counts each artist’s album tags by genre, as the join did', async () => {
    const join: Record<string, Record<string, number>> = {};
    for (const r of db
      .prepare(
        `SELECT c.artist_id AS artist, gt.genre_id AS g, count(*) AS n FROM artist_credit c
         JOIN genre_tag gt ON gt.entity_type = 'release_group' AND gt.entity_id = c.entity_id
         WHERE c.entity_type = 'release_group' AND c.role = 'primary' GROUP BY c.artist_id, gt.genre_id`,
      )
      .all() as { artist: string; g: string; n: number }[]) {
      (join[r.artist] ??= {})[r.g] = r.n;
    }
    expect(Object.keys(join).length).toBeGreaterThan(0);
    expect(artistGenreCounts(await albumTagRows(), await albumArtistRows())).toEqual(join);
  });
});
