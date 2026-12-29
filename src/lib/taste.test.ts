import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { insertPlays, migratedDb, seedLibrary } from '../test/db';
import { forPlays, forScore, listening, tasteOf } from './taste';

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
});

const NOW = new Date('2026-06-30T00:00:00.000Z');
const play = (id: string, recording_id: string, day: string) => ({ id, user_id: 'u-owner', recording_id, played_at: `${day}T00:00:00.000Z`, ms_played: 200000, source: 'lastfm' });

describe('taste', () => {
  it('counts plays by song, artist and album, late ones for more', async () => {
    insertPlays(db, [play('1', 'b1', '2020-01-01'), play('2', 'b1', '2020-01-02'), play('3', 'c1', '2026-06-20')]);
    const heard = await listening('u-owner', NOW);
    expect(heard.songs).toEqual({ c1: 5, b1: 2 });
    expect(heard.artists).toEqual({ 'art-y': 5, 'art-x': 2 });
    expect(heard.albums).toEqual({ 'rg-c': 5, 'rg-b': 2 });
    expect(heard.onRepeat).toEqual(['rg-c']);
    expect(await listening(null)).toEqual({ artists: {}, albums: {}, songs: {}, onRepeat: [] });
  });

  it('gives more for a higher score and more plays, and nothing to a stranger', async () => {
    expect(forScore(95)).toBeGreaterThan(forScore(75));
    // Rated badly: less likely wanted than one not heard.
    expect(forScore(9)).toBeLessThan(0);
    expect(forPlays(0)).toBe(0);
    expect(forPlays(1e9)).toBe(14);
    const none = await tasteOf(null);
    expect([none.artist('art-x'), none.album('rg-a', ['art-x']), none.song('a1', ['art-x'])]).toEqual([0, 0, 0]);
    insertPlays(db, [play('1', 'c1', '2026-06-20')]);
    const mine = await tasteOf('u-owner');
    expect(mine.knows('art-y')).toBe(true);
    // Not heard, but by someone who is.
    expect(mine.song('unheard', ['art-y'])).toBeGreaterThan(0);
  });
});
