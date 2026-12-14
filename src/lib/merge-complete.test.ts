/**
 * A merge deletes the record going away, so everything it holds must move
 * to the one kept first. Tables that point at a record with ON DELETE
 * CASCADE would otherwise lose their rows silently (back covers, booklets,
 * set-apart artists, album descriptors went this way until 14 Dec).
 */
import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { insert, migratedDb, seedLibrary } from '../test/db';
import { foldEdition, mergeAlbums, mergeArtists, mergeRecordings } from './merge';

let db: DatabaseSync;
beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
});

const TARGETS = ['artist', 'release_group', 'release', 'recording', 'work'];

/** Every table.column that can name an artist, album, edition or song. */
function references(db: DatabaseSync): string[] {
  const out = new Set<string>();
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'search_index_%' AND name NOT LIKE '_cf%'`)
    .all() as { name: string }[];
  for (const { name } of tables) {
    for (const f of db.prepare(`SELECT "from" AS c, "table" AS t FROM pragma_foreign_key_list(?)`).all(name) as { c: string; t: string }[]) {
      if (TARGETS.includes(f.t)) out.add(`${name}.${f.c}`);
    }
    for (const c of db.prepare(`SELECT name FROM pragma_table_info(?)`).all(name) as { name: string }[]) {
      if (/^(entity_id|entity_a|entity_b|id_a|id_b|old_id|new_id)$|(recording|release|artist|release_group)_id$/.test(c.name)) out.add(`${name}.${c.name}`);
    }
  }
  return [...out].sort();
}

/** Every place an id still appears, outside the redirect and history kept on purpose. */
function leftBehind(db: DatabaseSync, id: string): string[] {
  const kept = new Set(['entity_redirect', 'removed_release_group', 'definition_run', 'job', 'search_index']);
  const hits: string[] = [];
  for (const ref of references(db)) {
    const [table, column] = ref.split('.') as [string, string];
    if (kept.has(table)) continue;
    const n = (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ?`).get(id) as { n: number }).n;
    if (n) hits.push(`${ref} (${n})`);
  }
  return hits;
}

describe('merge carries everything across', () => {
  it('knows every table that points at a record (a new one must be handled in merge.ts, then added here)', () => {
    expect(references(db)).toEqual([
      'album_demo.release_group_id',
      'album_descriptor.release_group_id',
      'album_descriptor_check.release_group_id',
      'album_descriptor_removed.release_group_id',
      'album_holiday.release_group_id',
      'anomaly.entity_a',
      'anomaly.entity_b',
      'artist_alias.artist_id',
      'artist_apart.artist_id',
      'artist_credit.artist_id',
      'artist_credit.entity_id',
      'artist_fact.artist_id',
      'artist_image.artist_id',
      'artist_link.artist_id',
      'artist_link.other_id',
      'artist_release_check.artist_id',
      'artist_url.artist_id',
      'confirmed_distinct.id_a',
      'confirmed_distinct.id_b',
      'definition_exclude.recording_id',
      'definition_pin.recording_id',
      'entity_redirect.new_id',
      'entity_redirect.old_id',
      'field_override.entity_id',
      'file.recording_id',
      'genre_tag.entity_id',
      'gut_conversion.recording_id',
      'holding.release_id',
      'inherited_score.from_recording_id',
      'inherited_score.recording_id',
      'listen_track.recording_id',
      'lookup_log.entity_id',
      'lyrics_rejected.recording_id',
      'new_release.artist_id',
      'play.recording_id',
      'queue_handoff.entity_id',
      'queue_skip.entity_id',
      'rating.entity_id',
      'recording.work_id',
      'recording_kind.recording_id',
      'recording_kind_skip.recording_id',
      'release.release_group_id',
      'release_group.id',
      'release_group.listen_release_id',
      'release_group.preferred_release_id',
      'release_group_series.release_group_id',
      'release_image.release_id',
      'release_label.release_id',
      'search_index.entity_id',
      'spotify_explicit_check.release_group_id',
      'spotify_link_miss.release_group_id',
      'track.recording_id',
      'track.release_id',
      'work.id',
      'work.preferred_recording_id',
    ]);
  });

  it('artists: facts, set apart, new releases and details', async () => {
    insert(db, 'artist', [{ id: 'art-y2', name: 'Yolanda', sort_name: 'Yolanda', source: 'manual', discogs_id: 'd1', bio: 'Born somewhere.' }]);
    insert(db, 'artist_fact', [{ artist_id: 'art-y2', property: 'award', value_id: 'Q1', label: 'An award', year: 2020 }]);
    insert(db, 'artist_apart', [{ artist_id: 'art-y2' }]);
    insert(db, 'artist_release_check', [{ artist_id: 'art-y2', checked_at: '2026-12-01' }]);
    insert(db, 'new_release', [{ spotify_id: 'sp1', artist_id: 'art-y2', title: 'New one', kind: 'album', release_date: '2026-12-01' }]);
    await mergeArtists('art-y', 'art-y2');
    expect(leftBehind(db, 'art-y2')).toEqual([]);
    expect(db.prepare(`SELECT discogs_id, bio FROM artist WHERE id = 'art-y'`).get()).toEqual({ discogs_id: 'd1', bio: 'Born somewhere.' });
    expect(db.prepare(`SELECT count(*) AS n FROM artist_fact WHERE artist_id = 'art-y'`).get()).toEqual({ n: 1 });
    expect(db.prepare(`SELECT count(*) AS n FROM artist_apart WHERE artist_id = 'art-y'`).get()).toEqual({ n: 1 });
    expect(db.prepare(`SELECT artist_id FROM new_release`).get()).toEqual({ artist_id: 'art-y' });
  });

  it('albums: descriptors, series, marks, your edition and hand edits', async () => {
    insert(db, 'descriptor', [{ id: 'dsc', name: 'test-only descriptor' }]);
    insert(db, 'series', [{ id: 'ser', name: 'A series' }]);
    insert(db, 'album_descriptor', [{ release_group_id: 'rg-b', descriptor_id: 'dsc' }]);
    insert(db, 'release_group_series', [{ release_group_id: 'rg-b', series_id: 'ser', number: '2' }]);
    insert(db, 'album_holiday', [{ release_group_id: 'rg-b' }]);
    insert(db, 'album_demo', [{ release_group_id: 'rg-b' }]);
    insert(db, 'queue_skip', [{ user_id: 'u-owner', entity_type: 'release_group', entity_id: 'rg-b' }]);
    db.prepare(`UPDATE release_group SET listen_release_id = 'r-b', genius_url = 'https://genius.com/albums/b' WHERE id = 'rg-b'`).run();
    insert(db, 'field_override', [
      { entity_type: 'release_group', entity_id: 'rg-b', field: 'title', value_json: '"B, renamed"', user_id: 'u-owner' },
      { entity_type: 'release_group', entity_id: 'rg-b', field: 'type', value_json: '"ep"', user_id: 'u-owner' },
    ]);
    await mergeAlbums('rg-a', 'rg-b');
    expect(leftBehind(db, 'rg-b')).toEqual([]);
    expect(db.prepare(`SELECT listen_release_id, genius_url FROM release_group WHERE id = 'rg-a'`).get()).toEqual({
      listen_release_id: 'r-b',
      genius_url: 'https://genius.com/albums/b',
    });
    for (const table of ['album_descriptor', 'release_group_series', 'album_holiday', 'album_demo']) {
      expect(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE release_group_id = 'rg-a'`).get(), table).toEqual({ n: 1 });
    }
    expect(db.prepare(`SELECT field FROM field_override WHERE entity_id = 'rg-a'`).all()).toEqual([{ field: 'type' }]);
    const snapshot = JSON.parse((db.prepare(`SELECT snapshot_json FROM entity_redirect WHERE old_id = 'rg-b'`).get() as { snapshot_json: string }).snapshot_json);
    expect(snapshot.field_overrides.map((o: { field: string }) => o.field).sort()).toEqual(['title', 'type']);
  });

  it('editions: pictures, labels and the edition you listen to', async () => {
    insert(db, 'label', [{ id: 'lab', name: 'A label' }]);
    insert(db, 'release_image', [{ id: 'img', release_id: 'r-a-deluxe', kind: 'back', art_key: 'k', source: 'manual' }]);
    insert(db, 'release_label', [{ release_id: 'r-a-deluxe', label_id: 'lab', catalog_number: 'CAT1' }]);
    db.prepare(`UPDATE release_group SET listen_release_id = 'r-a-deluxe' WHERE id = 'rg-a'`).run();
    await foldEdition('r-a', 'r-a-deluxe');
    expect(leftBehind(db, 'r-a-deluxe')).toEqual([]);
    expect(db.prepare(`SELECT release_id FROM release_image`).get()).toEqual({ release_id: 'r-a' });
    expect(db.prepare(`SELECT release_id FROM release_label`).get()).toEqual({ release_id: 'r-a' });
    expect(db.prepare(`SELECT listen_release_id FROM release_group WHERE id = 'rg-a'`).get()).toEqual({ listen_release_id: 'r-a' });
  });

  it('songs: details, skips and gut conversions', async () => {
    db.prepare(`UPDATE recording SET bpm = 120, explicit = 1, deezer_id = 55 WHERE id = 'b1'`).run();
    insert(db, 'queue_skip', [{ user_id: 'u-owner', entity_type: 'recording', entity_id: 'b1' }]);
    insert(db, 'gut_conversion', [{ user_id: 'u-owner', recording_id: 'b1', gut_offset: 0.2 }]);
    await mergeRecordings('b2', 'b1');
    expect(leftBehind(db, 'b1')).toEqual([]);
    expect(db.prepare(`SELECT bpm, explicit, deezer_id FROM recording WHERE id = 'b2'`).get()).toEqual({ bpm: 120, explicit: 1, deezer_id: 55 });
    expect(db.prepare(`SELECT count(*) AS n FROM queue_skip WHERE entity_id = 'b2'`).get()).toEqual({ n: 1 });
  });
});
