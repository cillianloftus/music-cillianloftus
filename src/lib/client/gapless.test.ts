import { describe, expect, it } from 'vitest';
import { albumLevel, decodeBudget, decodedBytes, fitsInMemory, joinTime } from './gapless';
import { levelFor } from './local-player';

const MB = 1024 * 1024;

describe('which songs are decoded ahead', () => {
  it('counts a song by its samples: stereo, 32-bit, at the device rate', () => {
    // Four minutes at 48 kHz: 11.52 M frames, 8 bytes each.
    expect(decodedBytes(240_000)).toBe(92_160_000);
    expect(decodedBytes(1000, 44_100)).toBe(44_100 * 8);
  });

  it('takes a share of what memory the device says it has, less on a phone that does not say', () => {
    expect(decodeBudget(8, false)).toBe(512 * MB);
    expect(decodeBudget(4, true)).toBe(256 * MB);
    expect(decodeBudget(1, true)).toBe(128 * MB);
    expect(decodeBudget(undefined, true)).toBe(192 * MB);
    expect(decodeBudget(undefined, false)).toBe(512 * MB);
  });

  it('decodes a concert’s songs, and leaves one too long to the element', () => {
    const laptop = decodeBudget(8, false);
    const phone = decodeBudget(4, true);
    // Camp Flog Gnaw's songs run three to five minutes.
    expect(fitsInMemory(5 * 60_000, phone)).toBe(true);
    // A fifteen-minute song (345 MB of samples) fits a laptop, not a 4 GB phone.
    expect(fitsInMemory(15 * 60_000, laptop)).toBe(true);
    expect(fitsInMemory(15 * 60_000, phone)).toBe(false);
    // Its length unknown: not risked.
    expect(fitsInMemory(null, laptop)).toBe(false);
    expect(fitsInMemory(0, laptop)).toBe(false);
  });
});

describe('joining the next song on', () => {
  it('starts it where the one playing ends, to the sample', () => {
    // Started at 10 s on the clock, 183.5 s long: the next at 193.5 s exactly.
    expect(joinTime(10, 183.5, 50)).toBe(193.5);
    // Started part way in (seeked to 60 s at clock 100): startAt is 40.
    expect(joinTime(40, 183.5, 100)).toBe(223.5);
  });

  it('will not join on once the end is (all but) past', () => {
    expect(joinTime(10, 183.5, 193.495)).toBeNull();
    expect(joinTime(10, 183.5, 200)).toBeNull();
  });
});

describe('how loud an album plays', () => {
  const song = (albumId: string | null, loudness: number | null) => ({ albumId, loudness });

  it('plays every song of an album at one level, the loudest song’s, so a join never jumps', () => {
    const queue = [song('live', -9), song('live', -12), song('live', -7), song('other', -20)];
    expect(albumLevel(queue, 0)).toBeCloseTo(levelFor(-7));
    expect(albumLevel(queue, 1)).toBeCloseTo(levelFor(-7));
    expect(albumLevel(queue, 2)).toBeCloseTo(levelFor(-7));
  });

  it('keeps a song’s own level with no album, and full volume with nothing measured', () => {
    const queue = [song(null, -8), song('a', null), song('a', null)];
    expect(albumLevel(queue, 0)).toBeCloseTo(levelFor(-8));
    expect(albumLevel(queue, 1)).toBe(1);
    expect(albumLevel(queue, 5)).toBe(1);
  });
});
