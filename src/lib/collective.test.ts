import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { migratedDb, seedLibrary } from '../test/db';
import { collectiveKey, collectiveSongIds, togetherHeading } from './collective';

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
  // A collective of Xavier and Pat, credited on nothing itself, active 2015 to 2016.
  db.prepare(`INSERT INTO artist (id, name, sort_name, source, kind, begin_date, begin_precision, end_date, end_precision) VALUES ('gsp', 'The Prep', 'Prep, The', 'manual', 'group', '2015', 'year', '2016', 'year')`).run();
  db.prepare(`INSERT INTO artist_link (artist_id, other_id, kind, source) VALUES ('art-x', 'gsp', 'member_of', 'manual'), ('art-p', 'gsp', 'member_of', 'manual')`).run();
  // Pat produced a1 (Album A, 2015) and b1 (Album B, 2020); Xavier is the artist on both.
  db.prepare(`INSERT INTO artist_credit (id, entity_type, entity_id, artist_id, role, position) VALUES ('cp1', 'recording', 'a1', 'art-p', 'producer', 1), ('cp2', 'recording', 'b1', 'art-p', 'producer', 1)`).run();
  db.prepare(`UPDATE recording SET first_release_date = '2015-03-02', date_precision = 'day' WHERE id = 'a1'`).run();
  db.prepare(`UPDATE recording SET first_release_date = '2020', date_precision = 'year' WHERE id = 'b1'`).run();
});

const songs = () => collectiveSongIds('gsp');

describe('a collective’s songs', () => {
  it('are those every member is credited on, any role, while it was active', async () => {
    expect(await songs()).toEqual(['a1']);
  });

  it('follow its dates when they change', async () => {
    db.prepare(`UPDATE artist SET end_date = NULL, end_precision = 'unknown' WHERE id = 'gsp'`).run();
    // b2 (Album B, 2020) was produced by Pat already (the seed), and comes in with b1.
    expect(await songs()).toEqual(['a1', 'b1', 'b2']);
    db.prepare(`UPDATE artist SET begin_date = '2016' WHERE id = 'gsp'`).run();
    expect(await songs()).toEqual(['b1', 'b2']);
  });

  it('leave out what is credited to the group itself', async () => {
    db.prepare(`INSERT INTO artist_credit (id, entity_type, entity_id, artist_id, role, position) VALUES ('cg', 'recording', 'a1', 'gsp', 'primary', 2)`).run();
    expect(await songs()).toEqual([]);
  });

  it('are keyed by members and years, and only for a group of two or more', async () => {
    expect(await collectiveKey('gsp')).toBe('2015-2016-art-p,art-x');
    expect(await collectiveKey('art-x')).toBe('');
  });

  it('are headed for how many made them', () => {
    expect(togetherHeading(3)).toBe('Songs by all three');
    expect(togetherHeading(2)).toBe('Songs by both');
  });
});

describe('more about a collective', () => {
  it('says its years, what each member did, who else is on its songs and their albums', async () => {
    const { collectiveAbout, roleName } = await import('./collective-about');
    // Yolanda mixed a1: on its only song, so a regular.
    db.prepare(`INSERT INTO artist_credit (id, entity_type, entity_id, artist_id, role, position) VALUES ('cy', 'recording', 'a1', 'art-y', 'mixer', 1), ('cx', 'recording', 'a1', 'art-x', 'composer', 3)`).run();
    const about = (await collectiveAbout('gsp', 'u-owner'))!;
    expect(about).toMatchObject({ from: 2015, to: 2016, ended: true, songs: 1 });
    const { memberRoles } = await import('./members');
    const roles = await memberRoles('gsp');
    expect(roles.get('art-p')).toEqual(['Producer']);
    expect(roles.get('art-x')).toEqual(['Artist', 'Writer']);
    // On fewer than three songs, nobody is a regular yet.
    expect(about.regulars).toEqual([]);
    expect(about.albums.map((a) => a.id)).toEqual(['rg-a']);
    expect(roleName('lead_vocals')).toBe('Lead vocals');
    expect(await collectiveAbout('art-x', 'u-owner')).toBeNull();
  });

  it('lists the songs one other person is on with it, and what they did', async () => {
    const { collectiveSongsWith } = await import('./collective-about');
    db.prepare(`INSERT INTO artist_credit (id, entity_type, entity_id, artist_id, role, position) VALUES ('cy', 'recording', 'a1', 'art-y', 'mixer', 1), ('cy2', 'recording', 'a1', 'art-y', 'background_vocals', 2)`).run();
    const songs = await collectiveSongsWith('gsp', 'art-y', 'u-owner');
    expect(songs.map((s) => [s.id, s.year, s.album_title])).toEqual([['a1', 2015, 'Album A']]);
    expect(songs[0]!.roles.sort()).toEqual(['Background vocals', 'Mixing engineer']);
    expect(await collectiveSongsWith('gsp', 'art-q', 'u-owner')).toEqual([]);
  });
});

describe('what each member brings', () => {
  it('says what only they do, then what they do most', async () => {
    const { telling } = await import('./members');
    const row = (artist_id: string, role: string, n: number, family: string, position: number) => ({ artist_id, role, n, family, position });
    // Four members over ten songs: all write and produce; one sings lead,
    // two play guitar, one plays drums, and one clapped once.
    const rows = ['a', 'b', 'c', 'd'].flatMap((m) => [row(m, 'writer', 10, 'writing', 1), row(m, 'producer', 10, 'production', 1)]);
    rows.push(row('a', 'lead_vocals', 9, 'performance', 1), row('a', 'guitar', 8, 'performance', 3), row('b', 'guitar', 10, 'performance', 3));
    rows.push(row('c', 'drums', 10, 'performance', 5), row('c', 'handclaps', 1, 'performance', 90));
    const roles = telling(rows, new Map(['a', 'b', 'c', 'd'].map((m) => [m, 10])));
    // What only they do first, then what they do most; never a one-off.
    expect(roles.get('a')).toEqual(['Lead vocals', 'Guitar', 'Writer', 'Producer']);
    expect(roles.get('b')).toEqual(['Guitar', 'Writer', 'Producer']);
    expect(roles.get('c')).toEqual(['Drums', 'Writer', 'Producer']);
    expect(roles.get('d')).toEqual(['Writer', 'Producer']);
  });
});
