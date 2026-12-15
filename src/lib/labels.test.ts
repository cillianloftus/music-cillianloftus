import { describe, expect, it } from 'vitest';
import type { TrackFact } from './discover';
import { labelSummary } from './labels';

const fact = (id: string, score: number, albumId: string, artist: string, genre?: string): TrackFact => ({
  id,
  title: `Song ${id}`,
  score,
  ratedAt: null,
  lengthMs: null,
  albumId,
  albumTitle: `Album ${albumId}`,
  albumType: 'album',
  released: '2025-01-01',
  position: 1,
  size: 10,
  extra: false,
  label: null,
  credits: [{ id: artist, name: artist, role: 'primary', label: 'primary', family: 'artist', position: 1, born: null }],
  genres: genre ? [{ id: genre, name: genre }] : [],
  plays: 2,
  axes: { arrangement: null, sound: null, songwriting: null, lyrics: null, performance: null, originality: null },
  gut: null,
  bpm: null,
  loudness: null,
  explicit: null,
  listeners: null,
});

const library = [
  fact('a', 96, 'x', 'quadeca', 'glitch pop'),
  fact('b', 90, 'x', 'quadeca', 'glitch pop'),
  fact('c', 80, 'y', 'oleka', 'folk'),
  fact('d', 60, 'z', 'someone', 'trap'),
  fact('e', 50, 'z', 'someone', 'trap'),
];

describe('a label’s songs', () => {
  it('sums up only the songs on its releases, against the whole library', () => {
    const s = labelSummary(new Set(['x', 'y']), library)!;
    expect(s.songs.map((x) => x.id)).toEqual(['a', 'b', 'c']);
    expect(s.median).toBe(90);
    expect(s.libraryAverage).toBe(75.2);
    expect(s.best.title).toBe('Song a');
    expect(s.worst.title).toBe('Song c');
    expect(s.artists.map((a) => [a.name, a.songs, a.average])).toEqual([
      ['quadeca', 2, 93],
      ['oleka', 1, 80],
    ]);
    // A genre on one song alone is left out.
    expect(s.genres).toEqual([{ id: 'glitch pop', name: 'glitch pop', songs: 2 }]);
    expect(s.plays).toBe(6);
  });

  it('says nothing with fewer than three rated songs', () => {
    expect(labelSummary(new Set(['x']), library)).toBeNull();
  });
});
