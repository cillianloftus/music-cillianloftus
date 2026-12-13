import { describe, expect, it } from 'vitest';
import type { TrackFact } from './discover';
import { coversWanted, feedPage, shuffled, themes } from './home-feed';

function fact(i: number): TrackFact {
  return {
    id: `r${i}`,
    title: `Song ${i}`,
    score: 60 + (i % 40),
    ratedAt: null,
    lengthMs: 200_000,
    albumId: `al${i % 12}`,
    albumTitle: `Album ${i % 12}`,
    albumType: 'album',
    released: '2015-01-01',
    position: i % 10,
    size: 10,
    extra: false,
    label: null,
    credits: [{ id: `ar${i % 5}`, name: `Artist ${i % 5}`, role: 'primary' }] as TrackFact['credits'],
    genres: [{ id: `g${i % 3}`, name: `genre ${i % 3}` }],
    plays: i % 30,
    axes: { arrangement: null, sound: null, songwriting: null, lyrics: null, performance: null, originality: null },
    gut: null,
    bpm: null,
    loudness: null,
    explicit: null,
    listeners: null,
  };
}

const facts = Array.from({ length: 120 }, (_, i) => fact(i));

describe('feedPage', () => {
  it('deals the same page for the same seed, and a new order for another', () => {
    const a = feedPage(facts, 's1', 0);
    expect(feedPage(facts, 's1', 0)).toEqual(a);
    const key = (x: ReturnType<typeof feedPage>) => x.map((i) => (i.kind === 'album' ? i.albumId : i.kind === 'song' ? i.fact.id : i.kind)).join();
    expect(key(feedPage(facts, 's2', 0))).not.toBe(key(a));
  });

  it('never puts two of a kind together, and goes on past the end of its pools', () => {
    for (const page of [0, 1, 7, 40]) {
      const items = feedPage(facts, 'x', page);
      expect(items.length).toBeGreaterThan(5);
      items.forEach((item, i) => i > 0 && expect(item.kind).not.toBe(items[i - 1]!.kind));
    }
  });

  it('moves on from page to page', () => {
    const albums = (p: number) => feedPage(facts, 'x', p).flatMap((i) => (i.kind === 'album' ? [i.albumId] : []));
    expect(albums(1)).not.toEqual(albums(0));
  });
});

describe('variety', () => {
  it('deals no themed list twice until they are all used', () => {
    const lists = themes(facts).length;
    const seen: string[] = [];
    for (let page = 0; seen.length < lists && page < 30; page++) {
      for (const item of feedPage(facts, 'v', page)) if (item.kind === 'list') seen.push(item.key);
    }
    expect(new Set(seen.slice(0, lists)).size).toBe(Math.min(lists, seen.length));
  });

  it('mixes the kinds differently from page to page', () => {
    const shape = (p: number) => feedPage(facts, 'v', p).map((i) => i.kind).join();
    expect(new Set([0, 1, 2, 3].map(shape)).size).toBeGreaterThan(1);
  });

  it('finds themes: years, genres, openers', () => {
    const keys = themes(facts).map((t) => t.key);
    expect(keys).toContain('year:2015');
    expect(keys).toContain('genre:g0');
    expect(keys).toContain('openers');
  });

  it('asks for every cover it shows, once', () => {
    const ids = coversWanted(feedPage(facts, 'v', 0));
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('shuffled', () => {
  it('keeps every item', () => {
    expect(shuffled([1, 2, 3, 4, 5], 'a').sort()).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('themes', () => {
  it('lists a song once under a producer credited twice on it', () => {
    const songs = Array.from({ length: 6 }, (_, i) => {
      const f = fact(i);
      f.credits = [
        ...f.credits,
        { id: 'p1', name: 'Producer', role: 'producer', label: 'producer' },
        { id: 'p1', name: 'Producer', role: 'executive_producer', label: 'executive producer' },
      ] as TrackFact['credits'];
      return f;
    });
    const list = themes(songs).find((t) => t.key === 'producer:p1');
    expect(list?.note).toBe('6 of their productions rated');
    expect(new Set(list?.songs.map((s) => s.id)).size).toBe(list?.songs.length);
  });
});
