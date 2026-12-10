import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { insert, migratedDb, seedLibrary } from '../test/db';
import { artistSuggestions, dismissSuggestion } from './artist-suggestions';

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
  // Played a lot, nothing of theirs here: Mac Miller. Played a little: Someone Else. Played and here: Xavier.
  insert(db, 'listen_track', [
    { key: 'name:mac miller|self care', artist: 'Mac Miller', title: 'Self Care', artist_key: 'mac miller', title_key: 'self care' },
    { key: 'name:mac miller|dang', artist: 'Mac Miller', title: 'Dang!', artist_key: 'mac miller', title_key: 'dang' },
    { key: 'name:someone else|tune', artist: 'Someone Else', title: 'Tune', artist_key: 'someone else', title_key: 'tune' },
    { key: 'name:xavier|song', artist: 'Xavier', title: 'Song', artist_key: 'xavier', title_key: 'song' },
  ]);
  const plays = (key: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `${key}-${i}`, user_id: 'u-owner', track_key: key, played_at: `2026-11-0${(i % 9) + 1}T00:00:${String(i).padStart(2, '0')}.000Z`, source: 'lastfm', counted: 1 }));
  insert(db, 'play', [...plays('name:mac miller|self care', 9), ...plays('name:mac miller|dang', 6), ...plays('name:someone else|tune', 2), ...plays('name:xavier|song', 30)]);
});

describe('artistSuggestions', () => {
  it('offers who is played here with none of their albums, with why, and not who is already here', async () => {
    const found = await artistSuggestions();
    const mac = found.find((s) => s.name === 'Mac Miller');
    expect(mac).toMatchObject({ kind: 'played', importAs: 'Mac Miller', reason: 'Played 15 times, across 2 songs, with none of their albums here' });
    expect(found.some((s) => s.name === 'Xavier')).toBe(false);
    expect(found.some((s) => s.name === 'Someone Else')).toBe(false);
  });

  it('keeps one turned down off the list', async () => {
    await dismissSuggestion('mac miller');
    expect((await artistSuggestions()).some((s) => s.name === 'Mac Miller')).toBe(false);
  });
});
