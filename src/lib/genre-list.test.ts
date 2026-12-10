import { describe, expect, it } from 'vitest';
import { MAX_GENRES, isList, parseGenreList, tidyGenre } from './genre-list';

describe('parseGenreList', () => {
  it('splits on commas, semicolons, lines, tabs, bullets and pipes', () => {
    expect(parseGenreList('Conscious Hip Hop, Jazz Rap; Boom Bap\nWest Coast Hip Hop\tG-Funk • Gangsta Rap | Trap')).toEqual([
      'conscious hip hop',
      'jazz rap',
      'boom bap',
      'west coast hip hop',
      'g-funk',
      'gangsta rap',
      'trap',
    ]);
  });

  it('tidies what a copied list carries', () => {
    expect(parseGenreList('1. “Jazz Rap”.\n- Abstract Hip Hop\n* (Experimental)\n  ,  ,')).toEqual(['jazz rap', 'abstract hip hop', 'experimental']);
  });

  it('takes the spelling of a genre already here, whatever its hyphens or capitals', () => {
    expect(parseGenreList('Hip-Hop, R&B, synth pop', ['hip hop', 'R&B', 'synth-pop'])).toEqual(['hip hop', 'R&B', 'synth-pop']);
  });

  it('keeps each once and at most the limit', () => {
    expect(parseGenreList('rock, Rock, ROCK, hip hop, hip-hop')).toEqual(['rock', 'hip hop']);
    const many = Array.from({ length: 30 }, (_, i) => `genre ${i}`).join(', ');
    expect(parseGenreList(many)).toHaveLength(MAX_GENRES);
  });

  it('leaves a slash inside a name alone', () => {
    expect(parseGenreList('hip hop/rap')).toEqual(['hip hop/rap']);
  });
});

describe('helpers', () => {
  it('tidyGenre and isList', () => {
    expect(tidyGenre('  2) "Neo-Soul" ')).toBe('neo-soul');
    expect(isList('jazz rap')).toBe(false);
    expect(isList('jazz rap, boom bap')).toBe(true);
    expect(isList('jazz rap\nboom bap')).toBe(true);
  });
});
