import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { insert, migratedDb, seedLibrary } from '../test/db';
import { placeFiles, safeName } from './download-names';
import { downloadList, uploadedGenres } from './import/files';

describe('names on the device', () => {
  it('are safe on every phone and computer', () => {
    expect(safeName('What? / "Yes": No...')).toBe('What Yes No');
    expect(safeName('Con')).toBe('_Con');
    expect(safeName('Concert')).toBe('Concert');
    expect(safeName('...')).toBe('Unknown');
    expect(safeName(`${'a'.repeat(119)} b`)).toBe('a'.repeat(119));
  });

  it('are never shared: the same song uploaded twice keeps two places, the first upload its own', () => {
    const f = { title: 'Song', album_artist: 'A', album_title: 'B', place: 1003 };
    const places = placeFiles([
      { ...f, id: 'later', path: 'a.flac', uploaded_at: '2026-12-02' },
      { ...f, id: 'first', path: 'b.flac', uploaded_at: '2026-12-01' },
      { ...f, id: 'mp3', path: 'c.mp3', uploaded_at: '2026-12-03' },
    ]);
    expect(places.get('first')!.file).toBe('03 Song.flac');
    expect(places.get('later')!.file).toBe('03 Song (2).flac');
    expect(places.get('mp3')!.file).toBe('03 Song.mp3');
  });
});

describe('uploaded files to pick from', () => {
  it('carry their artists, year and genres, with every genre above', async () => {
    const db = migratedDb();
    seedLibrary(db);
    (env as { DB: D1Database }).DB = d1(db);
    const up = { format: 'flac', audio_bytes: 10, uploaded_at: '2026-12-01' };
    insert(db, 'file', [
      { id: 'f1', recording_id: 'b1', path: 'x/b1.flac', audio_key: 'k1', ...up },
      { id: 'f2', recording_id: 'b2', path: 'x/b2.flac', audio_key: 'k2', ...up },
      { id: 'f3', recording_id: 'c1', path: 'x/c1.flac', format: 'flac' },
    ]);
    const files = await downloadList();
    expect(files.map((f) => [f.id, f.artists, f.year, f.loudness_lufs])).toEqual([
      ['f1', ['Xavier'], 2020, null],
      ['f2', ['Xavier'], 2020, null],
    ]);
    const genres = await uploadedGenres();
    expect([...genres.keys()].sort()).toEqual(['b1', 'b2']);
    expect(genres.get('b1')!.sort()).toEqual(['bedroom pop', 'indie pop', 'pop']);
    expect(genres.get('b2')).toEqual(['rock']);
  });
});
