import { describe, expect, it } from 'vitest';
import { albumVerdict, alignTracks, artistVerdict, songVerdict, type AlbumFacts, type SongFacts, type TrackFact } from './review-compare';

const track = (position: string, title: string, length_ms: number | null, recording_id = `r-${title}-${position}`, isrc: string | null = null): TrackFact => ({
  position,
  title,
  length_ms,
  recording_id,
  isrc,
});

const album = (tracks: TrackFact[], over: Partial<AlbumFacts> = {}): AlbumFacts => ({
  title: 'Album',
  type: 'Album',
  artists: ['Logic'],
  date: '2015',
  barcodes: [],
  tracks,
  ...over,
});

const song = (over: Partial<SongFacts> = {}): SongFacts => ({
  title: 'Song',
  artists: ['Logic'],
  length_ms: 200_000,
  isrc: null,
  work_id: null,
  genius_url: null,
  is_live: null,
  writers: [],
  ...over,
});

describe('alignTracks', () => {
  it('lines up by record, then ISRC, then title and length, then version', () => {
    const a = [track('1', 'Intro', 60_000, 'r1'), track('2', 'Run', 180_000, 'x', 'ISRC1'), track('3', 'Fade', 200_000), track('4', 'Glow', 210_000)];
    const b = [track('1', 'Glow (Remix)', 250_000), track('2', 'Fade', 201_000), track('3', 'Run', 179_000, 'y', 'ISRC1'), track('4', 'Intro', 60_000, 'r1'), track('5', 'Bonus', 100_000)];
    const rows = alignTracks(a, b);
    expect(rows.map((r) => [r.a?.title ?? null, r.b?.title ?? null, r.match])).toEqual([
      ['Intro', 'Intro', 'record'],
      ['Run', 'Run', 'isrc'],
      ['Fade', 'Fade', 'title'],
      ['Glow', 'Glow (Remix)', 'version'],
      [null, 'Bonus', null],
    ]);
  });

  it('never lets a weak match take a partner a strong one needs', () => {
    // A's first "Home" is only a title match for B's track, but A's second is the same record.
    const a = [track('1', 'Home', 200_000, 'a1'), track('2', 'Home', 200_000, 'shared')];
    const b = [track('1', 'Home', 200_000, 'shared')];
    const rows = alignTracks(a, b);
    expect(rows[1]!.match).toBe('record');
    expect(rows[0]!.match).toBeNull();
  });
});

describe('albumVerdict', () => {
  const three = [track('1', 'A', 100_000), track('2', 'B', 100_000), track('3', 'C', 100_000)];

  it('the same songs in the same order are one release, sure only on one barcode', () => {
    const b = three.map((t) => ({ ...t, recording_id: `${t.recording_id}-b` }));
    expect(albumVerdict(album(three), album(b), alignTracks(three, b))).toMatchObject({ verdict: 'identical', sure: false });
    expect(albumVerdict(album(three, { barcodes: ['123'] }), album(b, { barcodes: ['123'] }), alignTracks(three, b))).toMatchObject({ verdict: 'identical', sure: true });
  });

  it('every song of the smaller on the bigger is an edition', () => {
    const b = [...three, track('4', 'D', 100_000)];
    const { verdict, reasons } = albumVerdict(album(three), album(b), alignTracks(three, b));
    expect(verdict).toBe('edition');
    expect(reasons[0]!.text).toBe('All 3 songs of A are on B, which has 1 more');
  });

  it('little in common is two albums', () => {
    const b = [track('1', 'X', 100_000), track('2', 'Y', 100_000), track('3', 'Z', 100_000), track('4', 'W', 100_000)];
    expect(albumVerdict(album(three), album(b), alignTracks(three, b))).toMatchObject({ verdict: 'different', sure: true });
  });

  it('a remix single beside the original is two', () => {
    // As in the library: the same title, a different mix eleven seconds longer.
    const a = [track('1', 'bad guy', 194_000, 'solo')];
    const b = [track('1', 'bad guy', 205_000, 'remix')];
    expect(albumVerdict(album(a), album(b), alignTracks(a, b)).verdict).toBe('different');
  });
});

describe('songVerdict', () => {
  it('the same ISRC is one recording, sure when the lengths agree', () => {
    expect(songVerdict(song({ isrc: 'X1' }), song({ isrc: 'X1', length_ms: 230_000 }))).toMatchObject({ verdict: 'identical', sure: false });
    expect(songVerdict(song({ isrc: 'X1' }), song({ isrc: 'X1', length_ms: 201_000 }))).toMatchObject({ verdict: 'identical', sure: true });
  });

  it('a title, artist and length alone are never sure', () => {
    expect(songVerdict(song(), song({ length_ms: 200_500 })).sure).toBe(false);
  });

  it('same title, artist and length is one recording', () => {
    expect(songVerdict(song(), song({ length_ms: 201_000 })).verdict).toBe('identical');
  });

  it('a version word on one is a version', () => {
    expect(songVerdict(song(), song({ title: 'Song (Live)' })).verdict).toBe('version');
  });

  it('two songs that share only a name are different', () => {
    expect(songVerdict(song({ writers: ['A'] }), song({ artists: ['Someone Else'], writers: ['B'], length_ms: 300_000 }))).toMatchObject({ verdict: 'different', sure: true });
  });

  it('in a version pair, the version word counts for it', () => {
    const { verdict, reasons } = songVerdict(song({ title: "Don't Do It" }), song({ title: "Don't Do It (Instrumental)", length_ms: 189_000 }), { versionPair: true });
    expect(verdict).toBe('version');
    expect(reasons.find((r) => r.text === 'B is the instrumental')?.sign).toBe('same');
  });

  it('a version named on one, same title and artist, is sure unless the writers part', () => {
    const plain = song({ title: 'Killer' });
    expect(songVerdict(plain, song({ title: 'Killer (Remix)' }), { versionPair: true }).sure).toBe(true);
    expect(songVerdict(song({ title: 'Killer', writers: ['A'] }), song({ title: 'Killer (Remix)', writers: ['B'] }), { versionPair: true }).sure).toBe(false);
  });
});

describe('artistVerdict', () => {
  const artist = { mbid: null, disambiguation: null, area: null, begin: null, collaborators: [], genres: [] };

  it('two MusicBrainz artists with no one in common are two', () => {
    const { verdict } = artistVerdict(
      { ...artist, mbid: 'a', area: 'Dublin', disambiguation: 'Irish indie pop' },
      { ...artist, mbid: 'b', area: 'South Korea', disambiguation: 'Korean singer' },
    );
    expect(verdict).toBe('different');
    expect(artistVerdict({ ...artist, mbid: 'a', disambiguation: 'rapper' }, { ...artist, mbid: 'b', disambiguation: 'DJ' }).sure).toBe(true);
    expect(artistVerdict({ ...artist, mbid: 'a' }, { ...artist, mbid: 'b' }).sure).toBe(false);
  });

  it('sharing collaborators points to one', () => {
    const { verdict } = artistVerdict({ ...artist, collaborators: ['X', 'Y', 'Z'] }, { ...artist, mbid: 'b', collaborators: ['X', 'Y'] });
    expect(verdict).toBe('identical');
  });
});
