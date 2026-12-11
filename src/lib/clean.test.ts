import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { d1 } from '../test/d1';
import { migratedDb, seedLibrary } from '../test/db';

vi.mock('./musicbrainz/client', () => ({
  browseReleases: vi.fn(async () => [
    { id: 'mb-clean', title: 'Album B', status: 'Official', date: '2020', disambiguation: 'clean' },
    { id: 'mb-explicit', title: 'Album B', status: 'Official', date: '2020' },
  ]),
}));

const { isCleanRelease, isCleanTitle, removeCleanEditions } = await import('./clean');
const { chooseRelease } = await import('./import/musicbrainz');

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
});

describe('what counts as clean', () => {
  it('reads the edition’s note and its title, not a song that happens to say clean', () => {
    expect(isCleanRelease({ title: 'DAMN.', note: 'clean' })).toBe(true);
    expect(isCleanRelease({ title: 'Supermarket', note: 'Mastered for iTunes, clean lyrics' })).toBe(true);
    expect(isCleanRelease({ title: 'Number One (Album Version Edited)' })).toBe(true);
    expect(isCleanTitle('Song [Clean]')).toBe(true);
    expect(isCleanTitle('Song (Clean Version)')).toBe(true);
    expect(isCleanTitle('So Fresh, So Clean')).toBe(false);
    expect(isCleanTitle('Deep Cleaning')).toBe(false);
    expect(isCleanTitle('You Need to Calm Down (Clean Bandit remix)')).toBe(false);
    expect(isCleanTitle('Cleanin’ Out My Closet')).toBe(false);
    expect(isCleanRelease({ title: 'Justice', note: 'explicit' })).toBe(false);
  });

  it('is never the edition an import picks while another will do', () => {
    const pick = chooseRelease([
      { id: 'a', title: 'X', status: 'Official', date: '2017-04-14', disambiguation: 'clean' },
      { id: 'b', title: 'X', status: 'Official', date: '2017-04-14' },
    ]);
    expect(pick?.id).toBe('b');
  });
});

describe('clean editions already here', () => {
  it('go, their songs folding into the explicit twins with their ratings', async () => {
    // Album A's deluxe made a clean edition, with a clean a4 of its own that was rated.
    db.prepare(`UPDATE release SET note = 'clean' WHERE id = 'r-a-deluxe'`).run();
    db.prepare(`INSERT INTO recording (id, title, work_id, source) VALUES ('a1-clean', 'Song A1', 'w-a1', 'manual')`).run();
    db.prepare(`UPDATE track SET recording_id = 'a1-clean' WHERE id = 't-d1'`).run();
    db.prepare(`INSERT INTO rating (id, user_id, entity_type, entity_id, depth, gut_score) VALUES ('rt-clean', 'u-owner', 'recording', 'a1-clean', 'gut', 7)`).run();
    db.prepare(`UPDATE release_group SET preferred_release_id = 'r-a-deluxe' WHERE id = 'rg-a'`).run();

    const report = await removeCleanEditions();
    expect(report).toMatchObject({ removed: 1, folded: 1, queued: 0, stuck: [] });
    expect(db.prepare(`SELECT id FROM release WHERE release_group_id = 'rg-a'`).all()).toEqual([{ id: 'r-a' }]);
    expect(db.prepare(`SELECT entity_id FROM rating WHERE id = 'rt-clean'`).get()).toEqual({ entity_id: 'a1' });
  });

  it('with no explicit edition here, have it queued once, then go when it lands', async () => {
    db.prepare(`UPDATE release SET note = 'clean' WHERE id = 'r-b'`).run();
    db.prepare(`UPDATE release_group SET mbid = '11111111-1111-4111-8111-111111111111' WHERE id = 'rg-b'`).run();
    expect(await removeCleanEditions()).toMatchObject({ removed: 0, queued: 1 });
    expect(await removeCleanEditions()).toMatchObject({ removed: 0, queued: 0 });
    const job = db.prepare(`SELECT kind, payload_json FROM job`).get() as { kind: string; payload_json: string };
    expect(job.kind).toBe('import_release');
    expect(JSON.parse(job.payload_json).target).toEqual({ entity: 'release', mbid: 'mb-explicit' });
  });
});
