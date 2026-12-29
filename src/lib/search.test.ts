import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { insert, insertPlays, migratedDb, seedLibrary } from '../test/db';
import { search } from './search';
import { editDistance, fit, likely, read, searchable, toMatchQuery, vocabulary } from './search-text';

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
});

describe('toMatchQuery', () => {
  it('quotes each word as a prefix, so typed text is never FTS syntax, or the whole squashed', () => {
    expect(toMatchQuery('sigur')).toBe('"sigur"*');
    expect(toMatchQuery('sigur ros')).toBe('("sigur"* AND "ros"*) OR "sigurros"*');
    expect(toMatchQuery('NOT a OR "b"*')).toBe('("NOT"* AND "a"* AND "OR"* AND "b"*) OR "NOTaORb"*');
    expect(toMatchQuery('a$ap')).toBe('("a"* AND "ap"*) OR "asap"*');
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

describe('reading typed text', () => {
  it('leaves out joining words and knows numbers and "part" by their other spellings', () => {
    expect(read('Simon and Garfunkel').words.map((w) => w[0])).toEqual(['Simon', 'Garfunkel']);
    expect(read('the the').words.map((w) => w[0])).toEqual(['the', 'the']);
    expect(read('pt 2').words).toEqual([['pt', 'part'], ['2', 'two', 'ii']]);
  });

  it('searches one character only when it is a name in itself', () => {
    expect(['a', '7', 'é', ' '].map(searchable)).toEqual([false, false, false, false]);
    expect(['÷', '光', 'ab'].map(searchable)).toEqual([true, true, true]);
  });

  it('fits a name better the more nearly it is what was typed', () => {
    const names = ['Nasty', 'Nasty (Remix)', 'Nasty Girl', 'Nastya', 'So Nasty'];
    const fits = names.map((n) => fit(n, read('nasty')));
    expect(fits).toEqual([...fits].sort((a, b) => b - a));
    expect(fit('Young Sinatra IV', read('young sinatra 4'))).toBeGreaterThan(98);
    expect(fit('Bad As We Wanna Be', read('bada'))).toBeLessThan(fit('Joey Bada$$', read('joey bada')));
  });

  it('puts mistyped words right from the names there are', () => {
    const words = vocabulary(['Quadeca', 'I Didn’t Mean to Haunt You', 'Joey Bada$$', 'Hunt']);
    const meant = (text: string) => likely(read(text), words)?.typed.words.map((w) => w[0]);
    expect(meant('quadecca')).toEqual(['quadeca']);
    expect(likely(read('badass'), words)!.typed.words[0]).toEqual(['badass', 'Bada$$']);
    // A word there is stays first; what it may be a slip for follows.
    expect(likely(read('hunt'), words)!.typed.words[0]).toEqual(['hunt', 'haunt']);
    expect(meant('zzzzzz')).toBeUndefined();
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

  it('puts an artist’s own records first when their name is typed whole, with the songs of theirs rated and played most', async () => {
    insert(db, 'release_group', [{ id: 'rg-named', title: 'Xavier Covers', type: 'album', source: 'manual' }]);
    insert(db, 'artist_credit', [{ id: 'c-named', entity_type: 'release_group', entity_id: 'rg-named', artist_id: 'art-y', position: 1, role: 'primary' }]);
    db.prepare(`INSERT INTO search_index (kind, entity_id, name) VALUES ('release_group', 'rg-named', 'Xavier Covers')`).run();
    const play = (id: string, rec: string) => ({ id, user_id: 'u-owner', recording_id: rec, played_at: `2026-01-0${id}T00:00:00.000Z`, ms_played: 200000, source: 'lastfm' });
    insertPlays(db, [play('1', 'b2'), play('2', 'b2'), play('3', 'a4')]);

    const whole = await search('xavier', 'u-owner');
    expect(whole.albums.map((a) => a.id).slice(0, 2).sort()).toEqual(['rg-a', 'rg-b']);
    expect(whole.albums.map((a) => a.id)).toContain('rg-named');
    // a4 is rated and played; the rest rated, or only played (b2).
    expect(whole.tracks[0]?.id).toBe('a4');
    expect(whole.tracks.map((t) => t.id).sort()).toEqual(['a1', 'a2', 'a4', 'b1', 'b2']);

    // Typed in part: the title that matches comes first, and no songs are added.
    const part = await search('xavi', 'u-owner');
    expect(part.albums[0]?.id).toBe('rg-named');
    expect(part.tracks).toEqual([]);
  });

  it('guesses by what is rated and played: names that answer as well, by whose they are', async () => {
    insert(db, 'artist', ['one', 'two', 'three'].map((n) => ({ id: `art-${n}`, name: `Zed ${n}`, sort_name: n, source: 'manual' })));
    insert(db, 'recording', ['one', 'two', 'three'].map((n) => ({ id: `z-${n}`, title: `Zebra ${n}`, source: 'manual' })));
    insert(db, 'artist_credit', ['one', 'two', 'three'].map((n) => ({ id: `cz-${n}`, entity_type: 'recording', entity_id: `z-${n}`, artist_id: `art-${n}`, position: 1, role: 'primary' })));
    insert(db, 'rating', [{ id: 'r-z', user_id: 'u-owner', entity_type: 'recording', entity_id: 'z-three', depth: 'gut', gut_score: 9 }]);
    insertPlays(db, [1, 2, 3].map((n) => ({ id: `pz${n}`, user_id: 'u-owner', recording_id: 'z-two', played_at: `2026-02-0${n}T00:00:00.000Z`, ms_played: 200000, source: 'lastfm' })));
    const mine = await search('ze', 'u-owner');
    expect(mine.artists.map((a) => a.id)).toEqual(['art-three', 'art-two', 'art-one']);
    expect(mine.tracks.map((t) => t.id)).toEqual(['z-three', 'z-two', 'z-one']);
    // No releases of theirs here, so the song leads, not the artist.
    expect(mine.top).toBe('/track/z-three');
  });

  it('puts artists with no releases after those with some', async () => {
    insert(db, 'artist', [{ id: 'art-0', name: 'Yolanda', sort_name: 'Yolanda', source: 'manual' }, { id: 'art-1', name: 'Yolanda Bee', sort_name: 'Bee', source: 'manual' }]);
    insert(db, 'artist_credit', [{ id: 'c-bee', entity_type: 'release_group', entity_id: 'rg-c', artist_id: 'art-1', position: 2, role: 'primary' }]);
    expect((await search('yolanda', null)).artists.map((a) => a.id)).toEqual(['art-y', 'art-1', 'art-0']);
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

  const named = (rows: { id: string; title: string; by: string }[]) => {
    insert(db, 'recording', rows.map(({ id, title }) => ({ id, title, source: 'manual' })));
    insert(db, 'artist_credit', rows.map(({ id, by }) => ({ id: `c-${id}`, entity_type: 'recording', entity_id: id, artist_id: by, role: 'primary' })));
  };

  it('finds a song by its title and artist together, in any order', async () => {
    named([{ id: 'n-x', title: 'Nasty', by: 'art-x' }, { id: 'n-y', title: 'Nasty', by: 'art-y' }]);
    for (const query of ['xavier nasty', 'nasty xavier', 'nasty by xavier', 'xav nasty']) {
      const results = await search(query, 'u-owner');
      expect(results.tracks.map((t) => t.id), query).toEqual(['n-x']);
      expect(results.top, query).toBe('/track/n-x');
    }
  });

  it('finds an album by its artist and a word or its year, and a song by its album', async () => {
    expect((await search('xavier 2015', 'u-owner')).albums.map((a) => a.id)).toEqual(['rg-a']);
    insert(db, 'release_group', [{ id: 'rg-h', title: 'I Didn’t Mean to Haunt You', type: 'album', source: 'manual' }]);
    insert(db, 'artist_credit', [{ id: 'c-h', entity_type: 'release_group', entity_id: 'rg-h', artist_id: 'art-x', role: 'primary' }]);
    insert(db, 'release', [{ id: 'r-h', release_group_id: 'rg-h', title: 'I Didn’t Mean to Haunt You', source: 'manual' }]);
    named([{ id: 'joke', title: 'tell me a joke', by: 'art-x' }]);
    insert(db, 'track', [{ id: 't-joke', release_id: 'r-h', recording_id: 'joke', position: 1 }]);
    expect((await search('haunt xavier', 'u-owner')).albums[0]?.id).toBe('rg-h');
    expect((await search('joke haunt', 'u-owner')).tracks.map((t) => t.id)).toEqual(['joke']);
  });

  it('finds the songs two artists share', async () => {
    named([{ id: 'both', title: 'Shared', by: 'art-x' }]);
    insert(db, 'artist_credit', [{ id: 'c-both-y', entity_type: 'recording', entity_id: 'both', artist_id: 'art-y', role: 'featured' }]);
    expect((await search('yolanda xavier', 'u-owner')).tracks.map((t) => t.id)).toEqual(['both']);
  });

  it('puts what is rated before strangers of the same name', async () => {
    named([{ id: 'n-1', title: 'Nasty', by: 'art-y' }, { id: 'n-2', title: 'Nasty', by: 'art-x' }]);
    insert(db, 'rating', [{ id: 'r-n2', user_id: 'u-owner', entity_type: 'recording', entity_id: 'n-2', depth: 'gut', gut_score: 9 }]);
    expect((await search('nasty', 'u-owner')).tracks.map((t) => t.id)).toEqual(['n-2', 'n-1']);
  });

  it('puts several typos right at once, and says so', async () => {
    named([{ id: 'n-x', title: 'Haunted Ballroom', by: 'art-x' }]);
    const results = await search('xaveir haunted balroom', 'u-owner');
    expect(results.tracks.map((t) => t.id)).toEqual(['n-x']);
    expect(results.corrected).toBe('xavier haunted ballroom');
    expect((await search('haunted ballroom', 'u-owner')).corrected).toBeNull();
  });

  it('finds names that are only symbols', async () => {
    insert(db, 'release_group', [{ id: 'rg-divide', title: '÷', type: 'album', source: 'manual' }]);
    expect((await search('÷', null)).albums.map((a) => a.id)).toEqual(['rg-divide']);
  });

  it('finds genres, playlists and years, a genre typed whole standing out', async () => {
    insert(db, 'definition', [{ id: 'd-1', user_id: 'u-owner', name: 'Rainy bedroom', query_json: '{}' }]);
    const results = await search('bedroom', 'u-owner');
    expect(results.places.map((p) => p.href)).toEqual(['/genre/g-bedroom', '/playlist/d-1']);
    expect((await search('indie pop', 'u-owner')).top).toBe('/genre/g-indie');
    expect((await search('2015', 'u-owner')).top).toBe('/year/2015');
  });

  it('keeps bootlegs waiting to be cleared out', async () => {
    db.exec(`UPDATE release_group SET official = 0 WHERE id = 'rg-c'`);
    expect((await search('album c', 'u-owner')).albums).toEqual([]);
    expect((await search('yolanda 1999', 'u-owner')).albums).toEqual([]);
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
