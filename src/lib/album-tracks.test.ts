import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { migratedDb, seedLibrary } from '../test/db';
import { albumSheet, saveSheet, sheetChanges } from './album-tracks';
import { EditError } from './edits';

// Fixture (src/test/db.ts): Album A's standard edition has a1, a2, a3; its deluxe adds a4.

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
});

describe('albumSheet', () => {
  it('lists the standard edition first in order, then songs only on other editions', async () => {
    const sheet = await albumSheet('rg-a');
    expect(sheet.tracks.map((t) => [t.id, t.standard, t.position])).toEqual([
      ['a1', true, 1],
      ['a2', true, 2],
      ['a3', true, 3],
      ['a4', false, 4],
    ]);
    expect(sheet.tracks[3]!.editions).toEqual(['Album A (Deluxe)']);
    expect(sheet.tracks[0]!.kind).toBe('song');
    expect(sheet.albumGenres).toEqual(['indie pop']);
    expect(sheet.genreNames.length).toBeGreaterThan(0);
  });
});

describe('saveSheet', () => {
  const save = (body: unknown) => saveSheet('u-owner', 'rg-a', sheetChanges.parse(body));

  it('saves titles, kinds and genres in one batch, the last change to a cell winning', async () => {
    const { tracks, albumGenres } = await save({
      changes: [
        { track: 'a1', field: 'title', value: 'First draft' },
        { track: 'a1', field: 'title', value: 'Song A1 (Remastered)' },
        { track: 'a2', field: 'kind', value: 'interlude' },
        { track: 'a3', field: 'genres', value: ['Bedroom Pop', 'rock'] },
      ],
    });
    expect(tracks.map((t) => [t.id, t.title, t.kind, t.genres])).toEqual([
      ['a1', 'Song A1 (Remastered)', 'song', []],
      ['a2', 'Song A2', 'interlude', []],
      ['a3', 'Song A3', 'song', ['bedroom pop', 'rock']],
    ]);
    expect(albumGenres).toContain('indie pop');
  });

  it('refuses a track that is not on the album, and a kind that is not one', async () => {
    await expect(save({ changes: [{ track: 'b1', field: 'title', value: 'Mine now' }] })).rejects.toBeInstanceOf(EditError);
    await expect(save({ changes: [{ track: 'a1', field: 'kind', value: 'banger' }] })).rejects.toBeInstanceOf(EditError);
    expect(db.prepare(`SELECT title FROM recording WHERE id = 'b1'`).get()).toEqual({ title: 'Song B1' });
  });

  it('credits ticked tracks at once and answers with their new credits', async () => {
    const { tracks, credited } = await save({ credit: { role: 'writer', who: 'Xavier', mode: 'add', tracks: ['a1', 'a2', 'b1'] } });
    expect(credited).toBe(2);
    expect(tracks.map((t) => [t.id, t.writers])).toEqual([
      ['a1', ['Xavier']],
      ['a2', ['Xavier']],
    ]);
  });
});
