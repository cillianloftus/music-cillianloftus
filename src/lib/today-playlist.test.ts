import { describe, expect, it } from 'vitest';
import { assemble, noteNow, playlistName, type Candidate, type Pool } from './today-playlist';

describe('playlistName', () => {
  it('is the day and date', () => {
    expect(playlistName('2026-12-17')).toBe('Thursday 17th December');
    expect(playlistName('2027-01-01')).toBe('Friday 1st January');
    expect(playlistName('2026-12-22')).toBe('Tuesday 22nd December');
    expect(playlistName('2026-12-23')).toBe('Wednesday 23rd December');
    expect(playlistName('2026-12-11')).toBe('Friday 11th December');
    expect(playlistName('2026-12-12')).toBe('Saturday 12th December');
  });
});

describe('noteNow', () => {
  it('leaves the predicted score to the score column', () => {
    expect(noteNow('The Chronic came out 34 years ago today · predicted 85', false)).toBe('The Chronic came out 34 years ago today');
    expect(noteNow('Not rated yet; predicted 91', false)).toBe('Not rated yet, predicted to suit you');
    expect(noteNow('You gave it 95', false)).toBe('You gave it 95');
  });

  it('says a song rated since the morning was rated today', () => {
    expect(noteNow('Played 642 times, not rated yet · predicted 100', true)).toBe('Played 642 times, rated today');
    expect(noteNow('Not rated yet; predicted 91', true)).toBe('Rated today');
    expect(noteNow('New: scarlet, out 4 Dec · predicted 80', true)).toBe('New: scarlet, out 4 Dec');
  });
});

const MIN = 60_000;
let n = 0;
const song = (pool: Pool, artist: string, rank = 80, extra: Partial<Candidate> = {}): Candidate => ({
  id: `s${n++}`,
  artist,
  album: null,
  ms: 4 * MIN,
  spotify: true,
  local: false,
  pool,
  why: '',
  rank,
  predicted: null,
  ...extra,
});

/** Plenty of everything: 40 songs a pool, each pool's songs by ten artists. */
function plenty(): Candidate[] {
  const pools: Pool[] = ['liked', 'played', 'anniversary', 'new', 'predicted'];
  return pools.flatMap((p) => Array.from({ length: 40 }, (_, i) => song(p, `${p}-${i % 10}`, 70 + (i % 7))));
}

const minutes = (list: Candidate[], spotify = true) => list.filter((c) => c.spotify === spotify).reduce((m, c) => m + (c.ms ?? 0), 0) / MIN;

describe('today’s playlist', () => {
  it('runs to about three hours of Spotify songs', () => {
    const list = assemble(plenty(), { seed: '2026-12-14' });
    expect(minutes(list)).toBeGreaterThanOrEqual(180);
    expect(minutes(list)).toBeLessThan(185);
  });

  it('mixes the pools roughly by their shares', () => {
    const list = assemble(plenty(), { seed: '2026-12-14' });
    const count = (p: Pool) => list.filter((c) => c.pool === p).length;
    expect(count('liked')).toBeGreaterThan(count('played'));
    for (const p of ['liked', 'played', 'anniversary', 'new', 'predicted'] as Pool[]) expect(count(p)).toBeGreaterThan(0);
    // Interleaved, not one pool and then the next.
    expect(new Set(list.slice(0, 5).map((c) => c.pool)).size).toBeGreaterThanOrEqual(3);
  });

  it('gives a dry pool’s time to the others', () => {
    const list = assemble(
      plenty().filter((c) => c.pool !== 'anniversary'),
      { seed: 'x' },
    );
    expect(minutes(list)).toBeGreaterThanOrEqual(180);
  });

  it('keeps one artist from crowding it, and never twice in a row', () => {
    const list = assemble(plenty(), { seed: '2026-12-14' });
    const per = new Map<string, number>();
    for (const c of list) per.set(c.artist, (per.get(c.artist) ?? 0) + 1);
    expect(Math.max(...per.values())).toBeLessThanOrEqual(3);
    for (let i = 1; i < list.length; i++) expect(list[i]!.artist).not.toBe(list[i - 1]!.artist);
  });

  it('adds songs only on the site beyond the three hours, up to an hour of them', () => {
    const files = Array.from({ length: 40 }, (_, i) => song('liked', `file-${i}`, 95, { spotify: false, local: true }));
    const list = assemble([...plenty(), ...files], { seed: 'y' });
    expect(minutes(list)).toBeGreaterThanOrEqual(180);
    expect(minutes(list, false)).toBeGreaterThan(0);
    expect(minutes(list, false)).toBeLessThanOrEqual(60);
  });

  it('leaves out what nothing can play, and is the same for the same day', () => {
    const neither = song('liked', 'ghost', 99, { spotify: false, local: false });
    const a = assemble([neither, ...plenty()], { seed: 'z' });
    expect(a.some((c) => c.id === neither.id)).toBe(false);
    const fresh = plenty();
    expect(assemble(fresh.map((c) => ({ ...c })), { seed: 'z' }).map((c) => c.id)).toEqual(assemble(fresh.map((c) => ({ ...c })), { seed: 'z' }).map((c) => c.id));
  });
});
