import { describe, expect, it } from 'vitest';
import { keeps, lookIn, NO_FILTERS, plainName, wantedNames, whereabouts, type DeviceFile } from './device-files';

const file = (over: Partial<DeviceFile>): DeviceFile => ({
  id: 'one',
  name: 'Logic - 03 Song.flac',
  dir: ['Logic', 'Album'],
  file: '03 Song.flac',
  bytes: 1000,
  title: 'Song',
  album: 'Album',
  artists: ['Logic'],
  genres: ['boom bap', 'hip-hop'],
  year: 2014,
  format: 'flac',
  score: 84,
  levelled: false,
  ...over,
});
const state = (f: DeviceFile, found: { path: string; size: number }[]) => whereabouts([f], found).get(f.id);

describe('what this device has', () => {
  it('finds a file in its place, or anywhere under either name, by its size', () => {
    const f = file({});
    expect(state(f, [{ path: 'Logic/Album/03 Song.flac', size: 1000 }])).toBe('here');
    expect(state(f, [{ path: 'logic/album/03 song.FLAC', size: 1000 }])).toBe('here');
    expect(state(f, [{ path: 'Old/Logic - 03 Song.flac', size: 1000 }])).toBe('here');
    expect(state(f, [{ path: 'Logic - 03 Song (1).flac', size: 1000 }])).toBe('here');
  });

  it('is not fooled by another size, an unfinished file or another song', () => {
    const f = file({});
    expect(state(f, [{ path: 'Logic/Album/03 Song.flac', size: 999 }])).toBe('other');
    expect(state(f, [{ path: 'Logic/Album/03 Song.flac', size: 0 }])).toBe('missing');
    expect(state(f, [{ path: 'Logic/Album/04 Else.flac', size: 1000 }])).toBe('missing');
    expect(state(f, [])).toBe('missing');
  });

  it('compares names whatever the device did to them', () => {
    expect(plainName('What? Yes: No.FLAC')).toBe(plainName('What_ Yes_ No (2).flac'));
    expect(plainName('Beyonce\u0301.mp3')).toBe(plainName('Beyoncé.mp3'));
    expect(plainName('Song.mp3')).not.toBe(plainName('Song.flac'));
  });

  it('looks through folders within folders, asking the size only of names it wants', async () => {
    const asked: string[] = [];
    type Tree = { [name: string]: Tree | number };
    const dir = (tree: Tree): unknown => ({
      kind: 'directory',
      async *entries() {
        for (const [name, v] of Object.entries(tree)) {
          yield [name, typeof v === 'number' ? { kind: 'file', getFile: async () => (asked.push(name), { size: v }) } : dir(v)];
        }
      },
    });
    const found = await lookIn(dir({ 'cover.jpg': 5, Logic: { Album: { '03 Song.flac': 1000, 'other.flac': 7 } } }) as FileSystemDirectoryHandle, wantedNames([file({})]));
    expect(found).toEqual([{ path: 'Logic/Album/03 Song.flac', size: 1000 }]);
    expect(asked).toEqual(['03 Song.flac']);
  });

  it('says so when the folder itself cannot be read', async () => {
    const gone = { entries: () => { throw new Error('NotFoundError'); } } as unknown as FileSystemDirectoryHandle;
    await expect(lookIn(gone, new Set())).rejects.toThrow('NotFoundError');
  });
});

describe('filters', () => {
  const f = file({ title: 'Déjà Vu', artists: ['Beyoncé', 'JAY-Z'], album: "B'Day", dir: ['Beyoncé', "B'Day"] });
  const kept = (over: Partial<typeof NO_FILTERS>, on = f) => keeps({ ...NO_FILTERS, ...over }, on);

  it('keep everything until one is set', () => expect(kept({})).toBe(true));
  it('search every word, across title, album and artists, accents aside', () => {
    expect(kept({ q: 'beyonce deja' })).toBe(true);
    expect(kept({ q: 'beyonce halo' })).toBe(false);
  });
  it('go by artist, genre, decade, score, format and level, all at once', () => {
    expect(kept({ artist: 'JAY-Z', genre: 'hip-hop', decade: '2010', score: '80', format: 'flac', level: 'no' })).toBe(true);
    expect(kept({ artist: 'Logic' })).toBe(false);
    expect(kept({ genre: 'rock' })).toBe(false);
    expect(kept({ decade: '2000' })).toBe(false);
    expect(kept({ score: '90' })).toBe(false);
    expect(kept({ level: 'yes' })).toBe(false);
  });
  it('leave unrated and undated songs out of a score or a decade', () => {
    const bare = file({ score: null, year: null });
    expect(kept({ score: '50' }, bare)).toBe(false);
    expect(kept({ score: 'none' }, bare)).toBe(true);
    expect(kept({ decade: '2010' }, bare)).toBe(false);
  });
});
