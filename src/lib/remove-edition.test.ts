import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { insert, migratedDb, seedLibrary } from '../test/db';
import { foldStrandedSongs, removeEdition } from './editions';
import { EditError } from './edits';

// Fixture (src/test/db.ts): Album A's standard edition r-a has a1, a2, a3; its deluxe r-a-deluxe has a1, a2, a3, a4.

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
  // The deluxe carries its own recording of Song A2 (the clean one, say), played once.
  insert(db, 'recording', [{ id: 'a2-clean', title: 'Song A2', work_id: null, source: 'manual' }]);
  db.exec(`UPDATE track SET recording_id = 'a2-clean' WHERE release_id = 'r-a-deluxe' AND recording_id = 'a2'`);
  insert(db, 'listen_track', [{ key: 'name:x|song a2', artist: 'X', title: 'Song A2', artist_key: 'x', title_key: 'song a2', recording_id: 'a2-clean' }]);
  insert(db, 'play', [{ id: 'p1', user_id: 'u-owner', track_key: 'name:x|song a2', recording_id: 'a2-clean', played_at: '2026-11-01T00:00:00.000Z', source: 'lastfm', counted: 1 }]);
  db.exec(`UPDATE release_group SET listen_release_id = 'r-a-deluxe' WHERE id = 'rg-a'`);
});

describe('removeEdition', () => {
  it('removes an edition and folds a song only it had into the same song elsewhere', async () => {
    expect(await removeEdition('rg-a', 'r-a-deluxe')).toEqual({ folded: 1 });
    expect(db.prepare(`SELECT count(*) AS n FROM release WHERE id = 'r-a-deluxe'`).get()).toEqual({ n: 0 });
    expect(db.prepare(`SELECT count(*) AS n FROM recording WHERE id = 'a2-clean'`).get()).toEqual({ n: 0 });
    expect(db.prepare(`SELECT recording_id FROM play WHERE id = 'p1'`).get()).toEqual({ recording_id: 'a2' });
    // a4 had no twin: still in the library, on no album.
    expect(db.prepare(`SELECT count(*) AS n FROM recording WHERE id = 'a4'`).get()).toEqual({ n: 1 });
    expect(db.prepare(`SELECT listen_release_id FROM release_group WHERE id = 'rg-a'`).get()).toEqual({ listen_release_id: null });
    expect(db.prepare(`SELECT new_id FROM entity_redirect WHERE old_id = 'r-a-deluxe'`).get()).toEqual({ new_id: 'r-a' });
  });

  it('will not remove the standard edition, nor another album’s', async () => {
    await expect(removeEdition('rg-a', 'r-a')).rejects.toBeInstanceOf(EditError);
    await expect(removeEdition('rg-a', 'r-b')).rejects.toBeInstanceOf(EditError);
  });
});

describe('foldStrandedSongs', () => {
  it('folds a song on no album into its twin on one', async () => {
    db.exec(`UPDATE recording SET work_id = 'w-a2' WHERE id IN ('a2', 'a2-clean')`.replace("'w-a2'", "(SELECT id FROM work LIMIT 1)"));
    db.exec(`DELETE FROM track WHERE recording_id = 'a2-clean'`);
    expect(await foldStrandedSongs()).toMatchObject({ folded: 1 });
    expect(db.prepare(`SELECT recording_id FROM play WHERE id = 'p1'`).get()).toEqual({ recording_id: 'a2' });
  });
});
