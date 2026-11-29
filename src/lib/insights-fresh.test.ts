import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TrackFact } from './discover';
import { draw, freshness } from './client/rotate';
import { heardLately, ratedLately } from './lately';
import type { RecapView } from './recap/load';
import { spotlights } from './spotlight';

const NOW = Date.parse('2026-11-29T12:00:00Z');
const DAY = 86_400_000;

function fact(i: number, extra: Partial<TrackFact> = {}): TrackFact {
  const artist = `artist${i % 4}`;
  return {
    id: `t${i}`,
    title: `Track ${i}`,
    score: 70 + (i % 10),
    ratedAt: new Date(NOW - (100 - i) * DAY).toISOString(),
    lengthMs: 200_000,
    albumId: `album${i % 6}`,
    albumTitle: `Album ${i % 6}`,
    albumType: 'album',
    released: '2015-01-01',
    position: (i % 8) + 1,
    size: 8,
    extra: false,
    label: null,
    credits: [{ id: artist, name: artist.toUpperCase(), role: 'primary', label: 'primary', family: 'artist', position: 1, born: null }],
    genres: [{ id: `g${i % 3}`, name: `Genre ${i % 3}` }],
    plays: 0,
    axes: { arrangement: null, sound: null, songwriting: null, lyrics: null, performance: null, originality: null },
    gut: null,
    bpm: null,
    loudness: null,
    explicit: null,
    listeners: null,
    ...extra,
  };
}

describe('ratedLately', () => {
  it('compares the month with the usual and names its best', () => {
    // 100 tracks a day apart: the last 30 rated in the month. Make the month generous.
    const facts = Array.from({ length: 100 }, (_, i) => fact(i, i >= 70 ? { score: 90 + (i % 5) } : {}));
    const found = ratedLately(facts, NOW);
    const pace = found.find((f) => f.key === 'lately:pace')!;
    expect(pace.headline).toMatch(/^You’ve been generous this month: 30 songs averaging 92/);
    expect(pace.tone).toBe('up');
    const best = found.find((f) => f.key.startsWith('lately:best:'))!;
    expect(best.headline).toContain('94');
    expect(best.detail).toBe('Your highest-scored song of all.');
    expect(found.some((f) => f.key.startsWith('lately:artist:'))).toBe(true);
  });

  it('looks at the week while the month holds most of the library', () => {
    // 40 tracks, a day apart, all within six weeks: the month holds 30 of them.
    const facts = Array.from({ length: 40 }, (_, i) => ({ ...fact(i), ratedAt: new Date(NOW - (40 - i) * DAY).toISOString() }));
    expect(ratedLately(facts, NOW).find((f) => f.key === 'lately:pace')!.headline).toMatch(/^7 songs rated in the last week|this week: 7 songs/);
  });

  it('says nothing when nothing was rated lately', () => {
    expect(ratedLately([fact(0)], NOW + 400 * DAY)).toEqual([]);
  });
});

describe('heardLately', () => {
  it('reads the week from the recap', () => {
    const view = {
      recap: {
        totals: { minutes: 600, plays: 180, songs: 90, artists: 30, albums: 20, activeDays: 6, days: 7, estimatedShare: 0 },
        artists: [{ key: 'a', plays: 40, minutes: 120, songs: 8, topSong: 's1', isNew: false }],
        ratings: { ratedShare: 0.5, average: 80, unrated: [{ key: 's2', plays: 6, minutes: 20, artist: 'A', recording: 'r2', score: null, isNew: false }], best: [] },
        discoveries: { songs: 20, artists: 4, songShare: 0.15 },
      },
      previous: { plays: 100, minutes: 300, songs: 50, artists: 20 },
      songs: { s1: { title: 'One', artist: 'A' }, s2: { title: 'Two', artist: 'A' } },
      artists: { a: { name: 'A', id: 'art-a', art: null } },
    } as unknown as RecapView;
    const found = heardLately(view);
    expect(found.map((f) => f.headline)).toEqual([
      '10 hours of music this week, across 90 songs',
      'Your most played this week: A',
      'On repeat and not rated yet: “Two”',
      '4 artists new to you this week',
    ]);
    expect(found[0]!.detail).toBe('100% more than the week before.');
  });

  it('is empty without listening', () => {
    expect(heardLately(null)).toEqual([]);
  });
});

describe('spotlights', () => {
  const facts = Array.from({ length: 60 }, (_, i) => fact(i));

  it('draws artists and genres with enough songs, the same for the same day', () => {
    const a = spotlights(facts, { seed: '2026-11-29', count: 5 });
    expect(a).toHaveLength(5);
    expect(a.map((s) => s.key)).toEqual(spotlights(facts, { seed: '2026-11-29', count: 5 }).map((s) => s.key));
    for (const s of a) {
      expect(s.rated).toBeGreaterThanOrEqual(8);
      expect(s.best.score).toBeGreaterThanOrEqual(s.weakest.score);
      expect(s.rank).toBeLessThanOrEqual(s.of);
    }
  });

  it('draws a different order on another day', () => {
    const days = ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02'].map((d) => spotlights(facts, { seed: d, count: 7 }).map((s) => s.key).join());
    expect(new Set(days).size).toBeGreaterThan(1);
  });
});

describe('draw', () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
  });
  afterEach(() => {
    store.clear();
    delete (globalThis as { localStorage?: unknown }).localStorage;
  });

  it('keeps what was shown today away, and brings it back over a fortnight', () => {
    expect(freshness(undefined, NOW)).toBeGreaterThan(1);
    expect(freshness(NOW, NOW)).toBeLessThan(0.05);
    expect(freshness(NOW - 7 * DAY, NOW)).toBeCloseTo(0.52, 1);
    expect(freshness(NOW - 20 * DAY, NOW)).toBe(1);
  });

  it('works through the whole pool before repeating', () => {
    const pool = Array.from({ length: 12 }, (_, i) => ({ id: `f${i}`, weight: 1 / (1 + i * 0.1) }));
    let seed = 1;
    const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    const shown = new Set<string>();
    // Three visits of four, an hour apart: twelve different ones, almost surely.
    for (let visit = 0; visit < 3; visit++) for (const id of draw('t', pool, 4, NOW + visit * 3_600_000, random)) shown.add(id);
    expect(shown.size).toBeGreaterThanOrEqual(11);
  });
});
