import { describe, expect, it } from 'vitest';
import type { TrackFact } from './discover';
import type { RecentRating } from './overview';
import { localDay, ratingPulse, ratingSessions } from './home-pulse';

const NOW = Date.parse('2026-12-12T15:00:00Z');
const DAY = 86_400_000;

function fact(id: string, score: number, daysAgo: number | null): TrackFact {
  return {
    id,
    title: `Song ${id}`,
    score,
    ratedAt: daysAgo === null ? null : new Date(NOW - daysAgo * DAY).toISOString(),
    credits: [{ name: 'A', role: 'primary' }] as TrackFact['credits'],
    albumId: 'al',
  } as TrackFact;
}

describe('ratingPulse', () => {
  it('counts the week, the week before, the days and the streak', () => {
    const facts = [fact('a', 90, 0), fact('b', 70, 1), fact('c', 80, 2), fact('d', 60, 9), fact('e', 50, 30)];
    const p = ratingPulse(facts, NOW);
    expect(p.week).toBe(3);
    expect(p.weekBefore).toBe(1);
    expect(p.average).toBe(80);
    expect(p.usual).toBeNull(); // under twenty earlier ratings
    expect(p.days).toHaveLength(14);
    expect(p.days.at(-1)).toEqual({ day: '2026-12-12', count: 1 });
    expect(p.days.reduce((n, d) => n + d.count, 0)).toBe(4);
    expect(p.streak).toBe(3);
    expect(p.best).toMatchObject({ id: 'a', score: 90, by: 'A' });
  });

  it('keeps a streak alive through a day not yet rated', () => {
    const p = ratingPulse([fact('a', 90, 1), fact('b', 70, 2)], NOW);
    expect(p.streak).toBe(2);
    expect(ratingPulse([fact('a', 90, 3)], NOW).streak).toBe(0);
  });

  it('has a usual once there are twenty earlier ratings', () => {
    const earlier = Array.from({ length: 20 }, (_, i) => fact(`x${i}`, 70, 20 + i));
    expect(ratingPulse([...earlier, fact('a', 90, 0)], NOW).usual).toBe(70);
  });

  it('reads days in Dublin time', () => {
    expect(localDay(Date.parse('2026-07-01T23:30:00Z'))).toBe('2026-07-02');
  });
});

function rating(type: 'recording' | 'release_group', id: string, album: string | null, at: number, score = 80): RecentRating {
  return {
    entity_type: type,
    entity_id: id,
    title: `T${id}`,
    album_id: album,
    album_title: album ? `Album ${album}` : null,
    art_key: null,
    rated_at: new Date(NOW - at * 60_000).toISOString(),
    quality_score: score,
    personal_score: score,
    impact_note: null,
    credits: [],
  };
}

describe('ratingSessions', () => {
  it('gathers runs of one album, the album rating with them', () => {
    const s = ratingSessions([
      rating('release_group', 'X', null, 1),
      rating('recording', '1', 'X', 2),
      rating('recording', '2', 'X', 3),
      rating('recording', '3', 'Y', 4),
      rating('recording', '4', null, 5),
      rating('recording', '5', 'X', 6),
    ]);
    expect(s.map((x) => [x.albumId, x.songs.length, Boolean(x.album)])).toEqual([
      ['X', 2, true],
      ['Y', 1, false],
      [null, 1, false],
      ['X', 1, false],
    ]);
    expect(s[0]!.title).toBe('TX');
  });

  it('stops at the most asked for', () => {
    const many = Array.from({ length: 10 }, (_, i) => rating('recording', `${i}`, `A${i}`, i));
    expect(ratingSessions(many, 3)).toHaveLength(3);
  });
});
