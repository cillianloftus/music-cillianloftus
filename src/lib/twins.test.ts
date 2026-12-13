import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { insert, migratedDb, seedLibrary } from '../test/db';
import { findTwins, mergeTwins, nextTwins } from './twins';

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
  // a1 is rated (seedLibrary). Its single's copy: the same work and title, a tenth of a second apart.
  db.exec(`UPDATE recording SET length_ms = 217620 WHERE id = 'a1'`);
  insert(db, 'release_group', [{ id: 'rg-s', title: 'Song A1', type: 'single', source: 'manual' }]);
  insert(db, 'release', [{ id: 'r-s', release_group_id: 'rg-s', title: 'Song A1', source: 'manual' }]);
  insert(db, 'recording', [
    { id: 's1', title: 'Song A1', work_id: 'w-a1', length_ms: 217553, source: 'manual' },
    // The same song live: a different title, so never a twin.
    { id: 's2', title: 'Song A1 (Live)', work_id: 'w-a1', length_ms: 217600, source: 'manual' },
  ]);
  insert(db, 'track', [
    { id: 't-s1', release_id: 'r-s', recording_id: 's1', position: 1 },
    { id: 't-s2', release_id: 'r-s', recording_id: 's2', position: 2 },
  ]);
});

const trackOn = (id: string) => (db.prepare(`SELECT recording_id FROM track WHERE id = ?`).get(id) as { recording_id: string }).recording_id;

describe('twin recordings', () => {
  it('are found: same work, same title, the same length', async () => {
    expect((await nextTwins()).pairs).toEqual([['a1', 's1']]);
    expect(await findTwins(['s1'])).toEqual([['s1', 'a1']]);
  });

  it('become one song, the rated one kept, so the single shows its rating', async () => {
    expect(await mergeTwins({ budgetMs: 5_000, of: ['s1', 's2'] })).toBe(1);
    expect(trackOn('t-s1')).toBe('a1');
    expect(trackOn('t-s2')).toBe('s2');
    expect((await nextTwins()).pairs).toEqual([]);
  });

  it('are left alone once judged different', async () => {
    db.exec(`INSERT INTO confirmed_distinct (entity_type, id_a, id_b) VALUES ('recording', 'a1', 's1')`);
    expect(await mergeTwins({ budgetMs: 5_000 })).toBe(0);
    expect(trackOn('t-s1')).toBe('s1');
  });

  it('are looked for a batch at a time from where the last batch ended, not from the start', async () => {
    // A second pair, entered after the first.
    insert(db, 'recording', [
      { id: 'x1', title: 'Other', work_id: 'w-a1', length_ms: 100_000, source: 'manual' },
      { id: 'x2', title: 'Other', work_id: 'w-a1', length_ms: 100_500, source: 'manual' },
    ]);
    const first = await nextTwins(0, 1);
    expect(first.pairs).toEqual([['a1', 's1']]);
    expect(first.end).not.toBeNull();
    const second = await nextTwins(first.end!, 1);
    expect(second.pairs).toEqual([['x1', 'x2']]);
    expect((await nextTwins(second.end!, 1)).end).toBeNull();
  });

  it('merge through the library and leave it clear for a day once a pass finds nothing more', async () => {
    expect(await mergeTwins({ budgetMs: 5_000 })).toBe(1);
    expect(trackOn('t-s1')).toBe('a1');
    const setting = (key: string) => (db.prepare(`SELECT value FROM app_setting WHERE key = ?`).get(key) as { value: string } | undefined)?.value;
    expect(setting('twins_clear_at')).toBeTruthy();
    expect(setting('twins_cursor')).toBe('0:0');
    // Cleared: not looked through again today.
    insert(db, 'recording', [{ id: 's3', title: 'Song A1', work_id: 'w-a1', length_ms: 217600, source: 'manual' }]);
    expect(await mergeTwins({ budgetMs: 5_000 })).toBe(0);
  });
});
