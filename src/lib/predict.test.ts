import { describe, expect, it } from 'vitest';
import { accuracy, creditFeatures, predict, train, type Features, type Known } from './predict';

const song = (id: string, score: number, artist: string, album: string | null = null, genres: string[] = [], extra: Partial<Known> = {}): Known => ({
  id,
  score,
  artists: [artist],
  album,
  genres,
  producers: [],
  ...extra,
});

const stranger: Features = { artists: ['stranger'], album: null, genres: [], producers: [] };

describe('predicted scores', () => {
  // A loved artist, a disliked one, and a genre that runs high whoever plays it.
  const known: Known[] = [
    ...[90, 88, 92, 86, 91].map((s, i) => song(`l${i}`, s, 'loved', 'loved-1', ['rap'])),
    ...[50, 55, 48, 52].map((s, i) => song(`d${i}`, s, 'disliked', 'disliked-1', ['country'])),
    ...[80, 78, 82, 79, 81, 77].map((s, i) => song(`o${i}`, s, `other${i}`, null, ['rap'])),
  ];
  const model = train(known);

  it('leans toward how he rates the artist', () => {
    expect(predict(model, { ...stranger, artists: ['loved'] }).score).toBeGreaterThan(model.mean + 5);
    expect(predict(model, { ...stranger, artists: ['disliked'] }).score).toBeLessThan(model.mean - 5);
  });

  it('falls back on the average with nothing to go on, and says so', () => {
    const p = predict(model, stranger);
    expect(p.score).toBe(Math.round(model.mean));
    expect(p.basis).toBe(0);
  });

  it('a genre he likes lifts a stranger a little', () => {
    expect(predict(model, { ...stranger, genres: ['rap'] }).score).toBeGreaterThan(Math.round(model.mean));
  });

  it('a genre’s parent carries some of its lean to a sibling', () => {
    const tree = new Map([
      ['trap', ['hip hop']],
      ['boom bap', ['hip hop']],
    ]);
    const rated = [
      ...[92, 90, 94, 91, 93, 89, 95, 90].map((s, i) => song(`t${i}`, s, `a${i}`, null, ['trap'])),
      ...[60, 62, 58, 61, 59, 63, 57, 60].map((s, i) => song(`c${i}`, s, `b${i}`, null, ['country'])),
    ];
    const m = train(rated, tree);
    expect(predict(m, { ...stranger, genres: ['boom bap'] }).score).toBeGreaterThan(Math.round(m.mean));
  });

  it('does not count one person twice: an artist who always produces himself', () => {
    const self = [91, 89, 93, 90, 92, 88].map((s, i) => song(`s${i}`, s, 'self', null, [], { producers: ['self'] }));
    const m = train([...self, ...known]);
    const p = predict(m, { ...stranger, artists: ['self'], producers: ['self'] }).score;
    // His average for the artist is 90.5: fitted together, artist and
    // producer share it rather than each adding the whole of it.
    expect(p).toBeLessThanOrEqual(92);
    expect(p).toBeGreaterThan(m.mean + 5);
  });

  it('learns what his plays say from his ratings', () => {
    const played = [
      ...[90, 88, 92, 87, 91, 89].map((s, i) => song(`p${i}`, s, `x${i}`, null, [], { plays: 40 + i })),
      ...[60, 62, 58, 61, 59, 63].map((s, i) => song(`q${i}`, s, `y${i}`, null, [], { plays: i % 2 })),
    ];
    const m = train(played);
    const often = predict(m, { ...stranger, plays: 50 }).score;
    const never = predict(m, { ...stranger, plays: 0 }).score;
    expect(often).toBeGreaterThan(never + 5);
  });

  it('beats guessing the average on songs it has not seen', () => {
    const a = accuracy(known);
    expect(a.n).toBe(known.length);
    expect(a.error).toBeLessThan(a.baseline);
  });
});

describe('creditFeatures', () => {
  it('sorts credits into roles, each person once', () => {
    const f = creditFeatures([
      { id: 'logic', role: 'primary' },
      { id: 'logic', role: 'writer' },
      { id: '6ix', role: 'producer' },
      { id: '6ix', role: 'writer' },
      { id: 'kid', role: 'featured' },
      { id: 'pen', role: 'lyricist' },
      { id: 'mix', role: 'mixer' },
      { id: 'mix', role: 'mastering_engineer' },
    ]);
    expect(f).toEqual({ artists: ['logic'], producers: ['6ix'], writers: ['pen'], featured: ['kid'], others: ['mix'] });
  });
});
