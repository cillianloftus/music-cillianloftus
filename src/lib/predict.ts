/**
 * A predicted score for a song Cillian has not rated: what his ratings say
 * he is likely to give it. Each thing a song has (its artists, its album,
 * its genres, who produced it) has a lean, how far his scores for songs
 * with that thing sit from his usual score, trusted more the more songs
 * it rests on (each lean is shrunk toward nothing by a few imaginary
 * average songs). The album's and the genres' leans are what is left
 * once the artist's is counted, so one artist's albums are not counted
 * twice. Plays add a little: a song played often is one he likes.
 *
 * Pure, and tested; accuracy() measures it on his own ratings, each
 * predicted with itself left out.
 */

export interface Known {
  id: string;
  score: number;
  artists: string[];
  album: string | null;
  genres: string[];
  producers: string[];
}

export interface Features {
  artists: string[];
  album: string | null;
  genres: string[];
  producers: string[];
  /** His counted plays. */
  plays?: number;
}

export interface Prediction {
  score: number;
  /** How many of his ratings it rests on, beyond the overall average. */
  basis: number;
}

/** Imaginary average songs each lean is shrunk by. */
const SHRINK = { artist: 4, album: 2, genre: 10, producer: 6 };
/** How much of each lean counts. */
const WEIGHT = { artist: 1, album: 0.8, genre: 0.6, producer: 0.4 };

interface Sum {
  sum: number;
  n: number;
}

export interface Model {
  mean: number;
  artist: Map<string, Sum>;
  /** Album, genre and producer sums are of what is left after the artist's lean. */
  album: Map<string, Sum>;
  genre: Map<string, Sum>;
  producer: Map<string, Sum>;
  /** How many rated songs it was built on. */
  count: number;
}

const add = (map: Map<string, Sum>, key: string, value: number, sign = 1) => {
  const s = map.get(key) ?? { sum: 0, n: 0 };
  s.sum += sign * value;
  s.n += sign;
  map.set(key, s);
};

const lean = (s: Sum | undefined, k: number) => (s && s.n > 0 ? s.sum / (s.n + k) : 0);

const average = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

function artistLean(model: Model, artists: string[]): number {
  return average(artists.map((a) => lean(model.artist.get(a), SHRINK.artist)));
}

/** Builds the model from his rated songs. */
export function train(known: Known[]): Model {
  const mean = known.length ? average(known.map((k) => k.score)) : 70;
  const model: Model = { mean, artist: new Map(), album: new Map(), genre: new Map(), producer: new Map(), count: known.length };
  for (const k of known) for (const a of k.artists) add(model.artist, a, k.score - mean);
  for (const k of known) {
    const rest = k.score - mean - artistLean(model, k.artists);
    if (k.album) add(model.album, k.album, rest);
    for (const g of k.genres) add(model.genre, g, rest);
    for (const p of k.producers) add(model.producer, p, rest);
  }
  return model;
}

/** A song's predicted score, 0 to 100. */
export function predict(model: Model, f: Features): Prediction {
  const a = artistLean(model, f.artists);
  const b = lean(f.album ? model.album.get(f.album) : undefined, SHRINK.album);
  const g = average(f.genres.map((x) => lean(model.genre.get(x), SHRINK.genre)));
  const p = average(f.producers.map((x) => lean(model.producer.get(x), SHRINK.producer)));
  const plays = f.plays ? Math.min(4, Math.log1p(f.plays) * 1.2) : 0;
  const score = model.mean + WEIGHT.artist * a + WEIGHT.album * b + WEIGHT.genre * g + WEIGHT.producer * p + plays;
  const basis =
    f.artists.reduce((n, x) => n + (model.artist.get(x)?.n ?? 0), 0) + (f.album ? model.album.get(f.album)?.n ?? 0 : 0);
  return { score: Math.max(0, Math.min(100, Math.round(score))), basis };
}

/**
 * How far off predictions are: each rated song predicted from all the
 * others (the model trained without it), against just guessing the
 * average. Mean absolute error, in points.
 */
export function accuracy(known: Known[]): { error: number; baseline: number; n: number } {
  if (known.length < 2) return { error: 0, baseline: 0, n: 0 };
  let error = 0;
  let baseline = 0;
  const model = train(known);
  const n = known.length;
  const mean = model.mean;
  for (const k of known) {
    // The model as if this song had never been rated: its part taken out of
    // the sums, predicted, then put back (retraining per song is quadratic).
    // The mean shifting moves every other residual a little; small beside
    // the leans, so only the song's own part is taken out.
    const rest = k.score - mean - artistLean(model, k.artists);
    const out = (sign: number) => {
      for (const a of k.artists) add(model.artist, a, k.score - mean, sign);
      if (k.album) add(model.album, k.album, rest, sign);
      for (const g of k.genres) add(model.genre, g, rest, sign);
      for (const p of k.producers) add(model.producer, p, rest, sign);
    };
    out(-1);
    model.mean = (mean * n - k.score) / (n - 1);
    error += Math.abs(predict(model, k).score - k.score);
    baseline += Math.abs(model.mean - k.score);
    model.mean = mean;
    out(1);
  }
  return { error: error / n, baseline: baseline / n, n };
}
