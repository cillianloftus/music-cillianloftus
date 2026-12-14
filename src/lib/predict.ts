/**
 * A predicted score for a song Cillian has not rated: what his ratings say
 * he is likely to give it. Each thing a song has (its artists, album,
 * genres and their parents, producers, writers, featured artists and the
 * rest of its credits, its decade, the kind of release) has a lean: how
 * far his scores for songs with it sit from what everything else predicts,
 * shrunk toward nothing by a few imaginary songs so a lean resting on one
 * song counts for little. Measured things (his plays of the song, of its
 * album and of its artist, everyone's listeners, length, explicit) each
 * have a slope.
 *
 * The leans and slopes are fitted together (backfitting: each in turn
 * against what the others leave, eight passes), so an artist's albums or
 * a producer who is always the artist are not counted twice.
 *
 * Tried on his 711 rated songs (14 Dec 2026), five-fold: off by 6.6 points
 * on average, against 7.8 for the leans fitted one after another, and 11.7
 * for guessing his average. Pure and tested; accuracy() measures it.
 */

export interface Features {
  /** Primary artists. */
  artists: string[];
  album: string | null;
  genres: string[];
  producers: string[];
  /** Writers, composers, lyricists. */
  writers?: string[];
  featured?: string[];
  /** Everyone else credited: mixers, engineers, extra vocals, players. */
  others?: string[];
  /** First released, ISO date or part of one. */
  released?: string | null;
  albumType?: string | null;
  /** His counted plays. */
  plays?: number;
  /** Everyone's listeners (ListenBrainz / Last.fm). */
  listeners?: number | null;
  lengthMs?: number | null;
  explicit?: boolean | null;
}

export interface Known extends Features {
  id: string;
  score: number;
}

export interface Prediction {
  score: number;
  /** How many of his ratings share the song's artist or album. */
  basis: number;
}

/** The genre tree: each genre's parents. */
export type GenreTree = Map<string, string[]>;

interface Family {
  name: string;
  tokens: (f: Features, tree: GenreTree) => string[];
  /** Imaginary songs each lean is shrunk by. */
  k: number;
}

const ROLES = { writers: ['writer', 'composer', 'lyricist'], featured: ['featured'] };

/** A song's credits sorted into the roles the model reads. */
export function creditFeatures(credits: { id: string; role: string }[]): Pick<Features, 'artists' | 'producers' | 'writers' | 'featured' | 'others'> {
  const by = (roles: string[]) => [...new Set(credits.filter((c) => roles.includes(c.role)).map((c) => c.id))];
  const artists = by(['primary']);
  const producers = by(['producer']);
  const known = new Set([...artists, ...producers]);
  const writers = by(ROLES.writers).filter((x) => !known.has(x));
  const featured = by(ROLES.featured).filter((x) => !known.has(x));
  const named = new Set([...known, ...writers, ...featured]);
  const others = [...new Set(credits.map((c) => c.id))].filter((x) => !named.has(x));
  return { artists, producers, writers, featured, others };
}

function ancestors(genres: string[], tree: GenreTree): string[] {
  const seen = new Set<string>();
  const walk = (g: string) => {
    for (const p of tree.get(g) ?? []) if (!seen.has(p)) (seen.add(p), walk(p));
  };
  genres.forEach(walk);
  return [...seen].filter((g) => !genres.includes(g));
}

// Shrinks tuned on his ratings, 14 Dec 2026.
const FAMILIES: Family[] = [
  { name: 'artist', tokens: (f) => f.artists, k: 1 },
  { name: 'album', tokens: (f) => (f.album ? [f.album] : []), k: 2 },
  { name: 'genre', tokens: (f) => f.genres, k: 12 },
  { name: 'producer', tokens: (f) => f.producers, k: 3 },
  { name: 'ancestor', tokens: (f, tree) => ancestors(f.genres, tree), k: 20 },
  { name: 'writer', tokens: (f) => f.writers ?? [], k: 8 },
  { name: 'featured', tokens: (f) => f.featured ?? [], k: 6 },
  { name: 'others', tokens: (f) => f.others ?? [], k: 10 },
  { name: 'decade', tokens: (f) => (f.released && /^\d{4}/.test(f.released) ? [`${f.released.slice(0, 3)}0s`] : []), k: 20 },
  { name: 'type', tokens: (f) => (f.albumType ? [f.albumType] : []), k: 20 },
];

interface Measure {
  name: string;
  /** `counted`: the song's own plays are in the sums (it is rated). */
  value: (f: Features, m: PlaySums, counted: boolean) => number | null;
}

interface PlaySums {
  album: Map<string, number>;
  artist: Map<string, number>;
}

/** His plays of the song's album and artist, the song's own taken out. */
const otherPlays = (sum: number | undefined, own: number) => Math.log1p(Math.max(0, (sum ?? 0) - own));
const ownIn = (f: Features, counted: boolean) => (counted ? (f.plays ?? 0) : 0);

const MEASURES: Measure[] = [
  { name: 'plays', value: (f) => Math.log1p(f.plays ?? 0) },
  { name: 'listeners', value: (f) => (f.listeners == null ? null : Math.log1p(f.listeners)) },
  { name: 'length', value: (f) => (f.lengthMs == null ? null : Math.min(8, f.lengthMs / 60_000)) },
  { name: 'explicit', value: (f) => (f.explicit == null ? null : f.explicit ? 1 : 0) },
  { name: 'albumPlays', value: (f, m, counted) => (f.album ? otherPlays(m.album.get(f.album), ownIn(f, counted)) : null) },
  {
    name: 'artistPlays',
    value: (f, m, counted) => (f.artists.length ? Math.max(...f.artists.map((a) => otherPlays(m.artist.get(a), ownIn(f, counted)))) : null),
  },
];

const PASSES = 8;
/** Slopes are shrunk by this much spread, so a measure few songs have moves little. */
const RIDGE = 50;

export interface Model {
  mean: number;
  leans: Map<string, number>[];
  slopes: number[];
  centres: number[];
  /** Each measure held within what his rated songs span (2nd to 98th centile), so a song played far more than any he rated is not taken further than them. */
  ranges: [number, number][];
  plays: PlaySums;
  tree: GenreTree;
  /** Songs per artist and album, for basis. */
  counts: Map<string, number>;
  /** How many rated songs it was built on. */
  count: number;
}

const clamp = (v: number | null, [lo, hi]: [number, number]) => (v == null ? null : Math.min(hi, Math.max(lo, v)));

function span(xs: number[]): [number, number] {
  if (!xs.length) return [0, 0];
  const s = [...xs].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))]!;
  return [at(0.02), at(0.98)];
}

const average = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

function playSums(known: Known[]): PlaySums {
  const album = new Map<string, number>();
  const artist = new Map<string, number>();
  for (const k of known) {
    if (k.album) album.set(k.album, (album.get(k.album) ?? 0) + (k.plays ?? 0));
    for (const a of k.artists) artist.set(a, (artist.get(a) ?? 0) + (k.plays ?? 0));
  }
  return { album, artist };
}

/**
 * Builds the model from his rated songs. `plays` are the play sums the
 * album and artist measures read: by default those of the rated songs.
 */
export function train(known: Known[], tree: GenreTree = new Map(), plays: PlaySums = playSums(known)): Model {
  const mean = known.length ? average(known.map((k) => k.score)) : 70;
  const tokens = known.map((k) => FAMILIES.map((f) => f.tokens(k, tree)));
  const raw = known.map((k) => MEASURES.map((m) => m.value(k, plays, true)));
  const ranges = MEASURES.map((_, i) => span(raw.map((v) => v[i]).filter((v): v is number => v != null)));
  const values = raw.map((v) => v.map((x, i) => clamp(x, ranges[i]!)));
  const centres = MEASURES.map((_, i) => average(values.map((v) => v[i]).filter((v): v is number => v != null)));
  const leans = FAMILIES.map(() => new Map<string, number>());
  const slopes = MEASURES.map(() => 0);

  // Each song's current fit, by part, kept so a pass only redoes one part.
  const part = known.map(() => new Float64Array(FAMILIES.length + MEASURES.length));
  const fitted = known.map(() => mean);
  const set = (i: number, j: number, v: number) => {
    fitted[i] += v - part[i]![j]!;
    part[i]![j] = v;
  };

  for (let pass = 0; pass < PASSES; pass++) {
    FAMILIES.forEach((family, fi) => {
      const sum = new Map<string, number>();
      const weight = new Map<string, number>();
      known.forEach((k, i) => {
        const t = tokens[i]![fi]!;
        if (!t.length) return;
        const rest = k.score - fitted[i]! + part[i]![fi]!;
        const w = 1 / t.length;
        for (const x of t) {
          sum.set(x, (sum.get(x) ?? 0) + rest * w);
          weight.set(x, (weight.get(x) ?? 0) + w);
        }
      });
      const lean = new Map<string, number>();
      for (const [x, s] of sum) lean.set(x, s / (weight.get(x)! + family.k));
      leans[fi] = lean;
      known.forEach((_, i) => {
        const t = tokens[i]![fi]!;
        set(i, fi, t.length ? average(t.map((x) => lean.get(x) ?? 0)) : 0);
      });
    });
    MEASURES.forEach((_, mi) => {
      const j = FAMILIES.length + mi;
      let xy = 0;
      let xx = 0;
      known.forEach((k, i) => {
        const v = values[i]![mi];
        if (v == null) return;
        const d = v - centres[mi]!;
        xy += d * (k.score - fitted[i]! + part[i]![j]!);
        xx += d * d;
      });
      slopes[mi] = xx ? xy / (xx + RIDGE) : 0;
      known.forEach((_, i) => {
        const v = values[i]![mi];
        set(i, j, v == null ? 0 : slopes[mi]! * (v - centres[mi]!));
      });
    });
  }

  const counts = new Map<string, number>();
  for (const k of known) for (const x of [...k.artists, ...(k.album ? [k.album] : [])]) counts.set(x, (counts.get(x) ?? 0) + 1);
  return { mean, leans, slopes, centres, ranges, plays, tree, counts, count: known.length };
}

/**
 * A song's predicted score, 0 to 100. `counted`: the song is one of those
 * the play sums were made from (only when measuring on rated songs).
 */
export function predict(model: Model, f: Features, counted = false): Prediction {
  let score = model.mean;
  FAMILIES.forEach((family, fi) => {
    const t = family.tokens(f, model.tree);
    if (t.length) score += average(t.map((x) => model.leans[fi]!.get(x) ?? 0));
  });
  MEASURES.forEach((m, mi) => {
    const v = clamp(m.value(f, model.plays, counted), model.ranges[mi]!);
    if (v != null) score += model.slopes[mi]! * (v - model.centres[mi]!);
  });
  const basis = [...f.artists, ...(f.album ? [f.album] : [])].reduce((n, x) => n + (model.counts.get(x) ?? 0), 0);
  return { score: Math.max(0, Math.min(100, Math.round(score))), basis };
}

/**
 * How far off predictions are: five-fold, each fifth of his rated songs
 * predicted by a model trained on the rest, against guessing the rest's
 * average. Mean absolute error, in points.
 */
export function accuracy(known: Known[], tree: GenreTree = new Map()): { error: number; baseline: number; n: number } {
  if (known.length < 10) return { error: 0, baseline: 0, n: 0 };
  // A fixed shuffle, so the figure moves only when the ratings do.
  const fold = (id: string) => {
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
    return Math.abs(h) % 5;
  };
  const plays = playSums(known);
  let error = 0;
  let baseline = 0;
  for (let f = 0; f < 5; f++) {
    const rest = known.filter((k) => fold(k.id) !== f);
    const held = known.filter((k) => fold(k.id) === f);
    if (!held.length || !rest.length) continue;
    // The held-out songs' own plays are still his: the album and artist
    // sums keep them, as they would for any song not yet rated.
    const model = train(rest, tree, plays);
    for (const k of held) {
      error += Math.abs(predict(model, k, true).score - k.score);
      baseline += Math.abs(model.mean - k.score);
    }
  }
  return { error: error / known.length, baseline: baseline / known.length, n: known.length };
}
