import { describe, expect, it } from 'vitest';
import { coverLikeness, differenceHash, firstLines, hamming } from './review';

describe('covers', () => {
  const ramp = Array.from({ length: 72 }, (_, i) => (i % 9) * 10);
  const flipped = Array.from({ length: 72 }, (_, i) => 80 - (i % 9) * 10);

  it('hashes each pixel against the next', () => {
    expect(differenceHash(ramp)).toBe('0'.repeat(64));
    expect(differenceHash(flipped)).toBe('1'.repeat(64));
  });

  it('counts the bits that differ', () => {
    expect(hamming('0101', '0110')).toBe(2);
    expect(hamming(differenceHash(ramp), differenceHash(flipped))).toBe(64);
  });

  it('calls a few bits the same cover, a handful alike, many different', () => {
    expect(coverLikeness(0)).toBe('same');
    expect(coverLikeness(5)).toBe('same');
    expect(coverLikeness(10)).toBe('alike');
    expect(coverLikeness(30)).toBe('different');
  });
});

describe('firstLines', () => {
  it('skips section marks and blank lines', () => {
    expect(firstLines('[Intro]\n\nYeah, yeah\n(Woo)\nI said what I said\nThird line')).toEqual(['Yeah, yeah', 'I said what I said']);
  });

  it('gives nothing for nothing', () => {
    expect(firstLines('')).toEqual([]);
  });
});
