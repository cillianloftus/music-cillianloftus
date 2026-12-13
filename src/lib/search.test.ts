import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { insert, insertPlays, migratedDb, seedLibrary } from '../test/db';
import { editDistance, search, toMatchQuery } from './search';

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
});

describe('toMatchQuery', () => {
  it('quotes each word as a prefix, so typed text is never FTS syntax, or the whole squashed', () => {
    expect(toMatchQuery('sigur')).toBe('"sigur"*');
    expect(toMatchQuery('sigur ros')).toBe('("sigur"* "ros"*) OR "sigurros"*');
    expect(toMatchQuery('NOT a OR "b"*')).toBe('("NOT"* "a"* "OR"* "b"*) OR "NOTaORb"*');
    expect(toMatchQuery('a$ap')).toBe('("a"* "ap"*) OR "asap"*');
  });
});

describe('editDistance', () => {
  it('counts typos, a swapped pair as one', () => {
    expect(editDistance('quadeca', 'quadeca')).toBe(0);
    expect(editDistance('quadecca', 'quadeca')).toBe(1);
    expect(editDistance('qaudeca', 'quadeca')).toBe(1);
    expect(editDistance('kitten', 'sitting')).toBe(3);
    expect(editDistance('abc', 'xyzabc', 2)).toBe(3);
  });

  it('needs at least two characters', () => {
    expect(toMatchQuery('a')).toBeNull();
    expect(toMatchQuery('  ')).toBeNull();
  });
});

describe('search', () => {
  it('finds artists, albums and tracks by prefix', async () => {
    const results = await search('song a', 'u-owner');
    expect(results.tracks.map((t) => t.id).sort()).toEqual(['a1', 'a2', 'a3', 'c1']);
    expect((await search('xav', null)).artists.map((a) => a.id)).toEqual(['art-x']);
    expect((await search('album b', null)).albums.map((a) => a.id)).toEqual(['rg-b']);
  });

  it('finds an artist’s albums by their name, after any title matches', async () => {
    const results = await search('yolan', 'u-owner');
    expect(results.artists).toEqual([expect.objectContaining({ id: 'art-y', name: 'Yolanda', releases: 1 })]);
    expect(results.albums.map((a) => a.id)).toEqual(['rg-c']);
  });

  it('puts an artist’s own records first when their name is typed whole, with the songs of theirs played most', async () => {
    insert(db, 'release_group', [{ id: 'rg-named', title: 'Xavier Covers', type: 'album', source: 'manual' }]);
    insert(db, 'artist_credit', [{ id: 'c-named', entity_type: 'release_group', entity_id: 'rg-named', artist_id: 'art-y', position: 1, role: 'primary' }]);
    db.prepare(`INSERT INTO search_index (kind, entity_id, name) VALUES ('release_group', 'rg-named', 'Xavier Covers')`).run();
    const play = (id: string, rec: string) => ({ id, user_id: 'u-owner', recording_id: rec, played_at: `2026-01-0${id}T00:00:00.000Z`, ms_played: 200000, source: 'lastfm' });
    insertPlays(db, [play('1', 'b2'), play('2', 'b2'), play('3', 'a4')]);

    const whole = await search('xavier', 'u-owner');
    expect(whole.albums.map((a) => a.id).slice(0, 2).sort()).toEqual(['rg-a', 'rg-b']);
    expect(whole.albums.map((a) => a.id)).toContain('rg-named');
    expect(whole.tracks.map((t) => t.id)).toEqual(['b2', 'a4']);

    // Typed in part: the title that matches comes first, and no songs are added.
    const part = await search('xavi', 'u-owner');
    expect(part.albums[0]?.id).toBe('rg-named');
    expect(part.tracks).toEqual([]);
  });

  it('ignores accents in both directions', async () => {
    insert(db, 'artist', [{ id: 'art-b', name: 'Björk', sort_name: 'Björk', source: 'manual' }]);
    expect((await search('bjork', null)).artists.map((a) => a.id)).toEqual(['art-b']);
    expect((await search('björ', null)).artists.map((a) => a.id)).toEqual(['art-b']);
  });

  it('matches across apostrophes, typed or not', async () => {
    insert(db, 'release_group', [{ id: 'rg-d', title: 'I Didn’t Mean to Haunt You', type: 'album', source: 'manual' }]);
    for (const query of ['didnt', "didn't", 'didn’t mean']) {
      expect((await search(query, null)).albums.map((a) => a.id), query).toEqual(['rg-d']);
    }
  });

  it('finds names however they are punctuated', async () => {
    insert(db, 'artist', [
      { id: 'art-k', name: 'K.A.A.N.', sort_name: 'K.A.A.N.', source: 'manual' },
      { id: 'art-acdc', name: 'AC/DC', sort_name: 'AC/DC', source: 'manual' },
      { id: 'art-asap', name: 'A$AP Rocky', sort_name: 'A$AP Rocky', source: 'manual' },
    ]);
    for (const [query, id] of [
      ['kaan', 'art-k'],
      ['KAA', 'art-k'],
      ['k.a.a.n', 'art-k'],
      ['acdc', 'art-acdc'],
      ['ac dc', 'art-acdc'],
      ['asap', 'art-asap'],
      ['asap rocky', 'art-asap'],
      ['rocky', 'art-asap'],
    ]) {
      expect((await search(query!, null)).artists.map((a) => a.id), query).toContain(id);
    }
  });

  it('forgives a typo when nothing matches exactly', async () => {
    insert(db, 'artist', [{ id: 'art-q', name: 'Quadeca', sort_name: 'Quadeca', source: 'manual' }]);
    expect((await search('quadecca', null)).artists.map((a) => a.id)).toEqual(['art-q']);
    expect((await search('quadeka', null)).artists.map((a) => a.id)).toEqual(['art-q']);
    // Too far off to be a typo.
    expect((await search('quarterly', null)).artists).toEqual([]);
  });

  it('follows renames', async () => {
    db.exec("UPDATE artist SET name = 'Xenia' WHERE id = 'art-x'");
    expect((await search('xav', null)).artists).toEqual([]);
    expect((await search('xen', null)).artists.map((a) => a.id)).toEqual(['art-x']);
  });
});

describe('renaming (0095)', () => {
  const entries = (id: string) =>
    (db.prepare(`SELECT name FROM search_index WHERE entity_id = ? ORDER BY name`).all(id) as { name: string }[]).map((r) => r.name);

  it('swaps the old title for the new, found by its words', () => {
    insert(db, 'recording', [{ id: 'ren-1', title: "Don't Stop (AC/DC)", source: 'manual' }]);
    db.prepare(`UPDATE recording SET title = 'Keep Going' WHERE id = 'ren-1'`).run();
    expect(entries('ren-1')).toEqual(['Keep Going KeepGoing']);
  });

  it('takes out an entry with no words to find it by', () => {
    insert(db, 'release_group', [{ id: 'ren-2', title: '!!!', type: 'album', source: 'manual' }]);
    db.prepare(`UPDATE release_group SET title = 'Chk Chk Chk' WHERE id = 'ren-2'`).run();
    expect(entries('ren-2')).toEqual(['Chk Chk Chk ChkChkChk']);
  });

  it('takes out an entry out of step with its title', () => {
    insert(db, 'recording', [{ id: 'ren-3', title: 'First', source: 'manual' }]);
    db.prepare(`UPDATE search_index SET name = 'Something else' WHERE entity_id = 'ren-3'`).run();
    db.prepare(`UPDATE recording SET title = 'Second' WHERE id = 'ren-3'`).run();
    expect(entries('ren-3')).toEqual(['Second']);
  });

  it('leaves other songs of the same title alone', () => {
    insert(db, 'recording', [{ id: 'ren-4', title: 'Intro', source: 'manual' }, { id: 'ren-5', title: 'Intro', source: 'manual' }]);
    db.prepare(`UPDATE recording SET title = 'Outro' WHERE id = 'ren-4'`).run();
    expect(entries('ren-4')).toEqual(['Outro']);
    expect(entries('ren-5')).toEqual(['Intro']);
  });
});
