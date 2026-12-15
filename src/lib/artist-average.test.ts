import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { insert, migratedDb, seedLibrary } from '../test/db';
import { countedReleases } from './artist-average';

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
  // A single of Song A2 (on Album A), a single of a song on no album, and a remix single.
  insert(db, 'recording', [
    { id: 'x1', title: 'Song X', source: 'manual' },
    { id: 'a2-mix', title: 'Song A2 (Club Remix)', source: 'manual' },
  ]);
  insert(db, 'release_group', [
    { id: 'rg-s-a2', title: 'Song A2', type: 'single', source: 'manual' },
    { id: 'rg-s-x', title: 'Song X', type: 'single', source: 'manual' },
    { id: 'rg-s-mix', title: 'Song A2 (Club Remix)', type: 'single', source: 'manual' },
  ]);
  insert(db, 'release', [
    { id: 'r-s-a2', release_group_id: 'rg-s-a2', title: 'Song A2', source: 'manual' },
    { id: 'r-s-x', release_group_id: 'rg-s-x', title: 'Song X', source: 'manual' },
    { id: 'r-s-mix', release_group_id: 'rg-s-mix', title: 'Song A2 (Club Remix)', source: 'manual' },
  ]);
  insert(db, 'track', [
    { id: 't-s-a2', release_id: 'r-s-a2', recording_id: 'a2', position: 1 },
    { id: 't-s-x', release_id: 'r-s-x', recording_id: 'x1', position: 1 },
    { id: 't-s-mix', release_id: 'r-s-mix', recording_id: 'a2-mix', position: 1 },
  ]);
});

const rel = (id: string, type: string, title: string, quality_score: number | null) => ({ id, type, title, quality_score });

describe('the releases an artist’s average is taken over', () => {
  it('leaves out versions and singles whose songs are on a rated album', async () => {
    const counted = await countedReleases([
      rel('rg-a', 'album', 'Album A', 50),
      rel('rg-s-a2', 'single', 'Song A2', 80),
      rel('rg-s-x', 'single', 'Song X', 70),
      rel('rg-s-mix', 'single', 'Song A2 (Club Remix)', 80),
      rel('rg-b', 'album', 'Album B', null),
    ]);
    expect(counted.map((a) => a.id).sort()).toEqual(['rg-a', 'rg-s-x']);
  });

  it('keeps a single whose song is only on a later edition of the album', async () => {
    // Bonus A4 is on Album A's deluxe alone; Album A's score is its standard edition's.
    insert(db, 'release_group', [{ id: 'rg-s-a4', title: 'Bonus A4', type: 'single', source: 'manual' }]);
    insert(db, 'release', [{ id: 'r-s-a4', release_group_id: 'rg-s-a4', title: 'Bonus A4', source: 'manual' }]);
    insert(db, 'track', [{ id: 't-s-a4', release_id: 'r-s-a4', recording_id: 'a4', position: 1 }]);
    const counted = await countedReleases([rel('rg-a', 'album', 'Album A', 50), rel('rg-s-a4', 'single', 'Bonus A4', 77)]);
    expect(counted.map((a) => a.id).sort()).toEqual(['rg-a', 'rg-s-a4']);
  });

  it('keeps a single whose album is not rated', async () => {
    const counted = await countedReleases([rel('rg-a', 'album', 'Album A', null), rel('rg-s-a2', 'single', 'Song A2', 80)]);
    expect(counted.map((a) => a.id)).toEqual(['rg-s-a2']);
  });
});
