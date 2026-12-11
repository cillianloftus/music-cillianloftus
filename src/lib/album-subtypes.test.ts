import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { migratedDb, seedLibrary } from '../test/db';
import { shelfOfKind } from './catalogue';

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
});

describe('Holiday and Demo albums', () => {
  it('stay off the albums shelf, though albums underneath', async () => {
    db.prepare(`INSERT INTO album_demo (release_group_id) VALUES ('rg-b')`).run();
    db.prepare(`INSERT INTO album_holiday (release_group_id) VALUES ('rg-c')`).run();
    const shelf = await shelfOfKind('u-owner', 'albums', 'name');
    expect(shelf.map((a) => a.id)).toEqual(['rg-a']);
  });
});
