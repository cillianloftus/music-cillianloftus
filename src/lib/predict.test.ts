import { describe, expect, it } from 'vitest';
import { accuracy, predict, train, type Known } from './predict';

const song = (id: string, score: number, artist: string, album: string | null = null, genres: string[] = []): Known => ({
  id,
  score,
  artists: [artist],
  album,
  genres,
  producers: [],
});

describe('predicted scores', () => {
  // A loved artist, a disliked one, and a genre that runs high whoever plays it.
  const known: Known[] = [
    ...[90, 88, 92, 86, 91].map((s, i) => song(`l${i}`, s, 'loved', 'loved-1', ['rap'])),
    ...[50, 55, 48, 52].map((s, i) => song(`d${i}`, s, 'disliked', 'disliked-1', ['country'])),
    ...[80, 78, 82, 79, 81, 77].map((s, i) => song(`o${i}`, s, `other${i}`, null, ['rap'])),
  ];
  const model = train(known);

  it('leans toward how he rates the artist', () => {
    const loved = predict(model, { artists: ['loved'], album: null, genres: [], producers: [] });
    const disliked = predict(model, { artists: ['disliked'], album: null, genres: [], producers: [] });
    expect(loved.score).toBeGreaterThan(model.mean + 5);
    expect(disliked.score).toBeLessThan(model.mean - 5);
  });

  it('falls back on the average with nothing to go on, and says so', () => {
    const p = predict(model, { artists: ['stranger'], album: null, genres: [], producers: [] });
    expect(p.score).toBe(Math.round(model.mean));
    expect(p.basis).toBe(0);
  });

  it('a genre he likes lifts a stranger a little', () => {
    const rap = predict(model, { artists: ['stranger'], album: null, genres: ['rap'], producers: [] });
    expect(rap.score).toBeGreaterThan(Math.round(model.mean));
  });

  it('plays add a little, never much', () => {
    const none = predict(model, { artists: ['stranger'], album: null, genres: [], producers: [] });
    const many = predict(model, { artists: ['stranger'], album: null, genres: [], producers: [], plays: 500 });
    expect(many.score - none.score).toBeGreaterThan(0);
    expect(many.score - none.score).toBeLessThanOrEqual(4);
  });

  it('beats guessing the average on songs it has not seen', () => {
    const a = accuracy(known);
    expect(a.n).toBe(known.length);
    expect(a.error).toBeLessThan(a.baseline);
  });
});
