import { describe, expect, it } from 'vitest';
import { favouriteScore } from './catalogue';
import { decodeDefinition } from './query/builder';
import { definitionSchema } from './query/schema';
import { discover, discoveries, pValue, pearson, separation, type Credit, type TrackFact } from './discover';

const credit = (id: string, role: string, extra: Partial<Credit> = {}): Credit => ({
  id,
  name: id[0]!.toUpperCase() + id.slice(1),
  role,
  label: role,
  family: role === 'primary' || role === 'featured' ? 'artist' : role === 'producer' ? 'production' : 'writing',
  position: 1,
  born: null,
  ...extra,
});

/** A small seeded random, so the library is the same every run. */
function random(seed: number) {
  // mulberry32
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Eighty tracks with patterns planted: whatever Rango produced scores ten
 * higher, longer songs score higher, and one track sinks its album.
 */
function library(): TrackFact[] {
  const rand = random(7);
  const facts: TrackFact[] = [];
  for (let i = 0; i < 80; i++) {
    const album = `album${i % 8}`;
    const rango = i % 4 === 0;
    const minutes = 2 + rand() * 4;
    let score = 70 + rand() * 8 + (rango ? 10 : 0) + minutes * 2;
    if (i === 9) score = 30; // the odd one out on album1
    facts.push({
      id: `t${i}`,
      title: `Track ${i}`,
      score,
      ratedAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
      lengthMs: minutes * 60000,
      albumId: album,
      albumTitle: `Album ${i % 8}`,
      albumType: 'album',
      released: `${2000 + (i % 8)}-01-01`,
      position: Math.floor(i / 8) + 1,
      size: 10,
      extra: false,
      label: null,
      credits: [credit(`artist${i % 5}`, 'primary'), ...(rango ? [credit('rango', 'producer')] : [credit(`other${i % 3}`, 'producer')])],
      genres: [],
      plays: 0,
      axes: { arrangement: null, sound: null, songwriting: null, lyrics: null, performance: null, originality: null },
      gut: null,
      bpm: null,
      loudness: null,
      explicit: null,
      listeners: null,
    });
  }
  return facts;
}

describe('statistics', () => {
  it('measures correlation', () => {
    expect(pearson([1, 2, 3, 4], [2, 4, 6, 8])).toBeCloseTo(1);
    expect(pearson([1, 2, 3, 4], [8, 6, 4, 2])).toBeCloseTo(-1);
    expect(pearson([1, 1, 1], [1, 2, 3])).toBeNull();
  });

  it('does not take three identical scores for certainty', () => {
    const { t } = separation([100, 100, 100], [90, 91, 89, 92, 88, 90]);
    expect(Math.abs(t)).toBeLessThan(10);
  });
});

describe('discover', () => {
  const found = discover(library(), { limit: 30 });

  it('finds the producer whose tracks score higher', () => {
    const rango = found.find((f) => f.key === 'credit:production:rango:producer');
    expect(rango?.headline).toMatch(/^Tracks Rango produced average \d+, \d+ points above the rest$/);
    expect(rango?.tone).toBe('up');
    expect(rango?.href).toBe('/artist/rango/as/producer');
  });

  it('finds that longer songs score higher', () => {
    expect(found.find((f) => f.key === 'trend:length')?.headline).toBe('The longer the song, the higher you rate it');
  });

  it('finds the track that sinks its album', () => {
    const odd = found.find((f) => f.key === 'odd:t9');
    expect(odd?.headline).toBe('“Track 9” is the one you’d skip on Album 1');
    expect(odd?.tone).toBe('down');
  });

  it('says nothing about noise', () => {
    const rand = random(3);
    const flat = library().map((f) => ({ ...f, score: 80 + rand() * 4, credits: [credit('solo', 'primary')], lengthMs: null }));
    expect(discover(flat).filter((f) => f.kind !== 'trend')).toEqual([]);
  });

  it('spreads the page across kinds before repeating one', () => {
    const top = discover(library(), { limit: 4 });
    const kinds = top.map((f) => f.kind);
    expect(new Set(kinds).size).toBeGreaterThanOrEqual(Math.min(3, kinds.length));
  });

  it('stays quiet with too little to go on', () => {
    expect(discover(library().slice(0, 5))).toEqual([]);
  });
});

describe('a pattern needs proof beyond one album', () => {
  // Tomas Moreno on 15 Dec: additional engineering on Ants From Up There
  // alone, Cillian's favourite album, "averaging 97".
  const favourite = (f: TrackFact, i: number): TrackFact =>
    f.albumId === 'album3' ? { ...f, score: 96 + (i % 4), credits: [...f.credits, credit('moreno', 'engineer', { family: 'engineering' })] } : f;

  it('says nothing about someone credited only on a favourite album', () => {
    const found = discover(library().map(favourite), { limit: 60 });
    expect(found.find((f) => f.key.includes('moreno'))).toBeUndefined();
  });

  it('still finds someone whose credits score high across albums', () => {
    // The same engineer on two albums' tracks, both well above the rest.
    const facts = library().map((f, i) =>
      f.albumId === 'album3' || f.albumId === 'album5' ? { ...f, score: 96 + (i % 4), credits: [...f.credits, credit('moreno', 'engineer', { family: 'engineering' })] } : f,
    );
    expect(discover(facts, { limit: 60 }).find((f) => f.key === 'credit:engineering:moreno:engineer')).toBeDefined();
  });
});

describe('favouriteScore', () => {
  it('is the rating alone until there is listening history', () => {
    expect(favouriteScore(92, 0, 0)).toBe(92);
  });

  it('lets plays settle songs rated alike, never bury a better one', () => {
    const most = 200;
    expect(favouriteScore(94, 200, most)).toBeGreaterThan(favouriteScore(95, 3, most));
    // born yesterday on 16 Nov: a 100 with two plays counted, against 93s played 68 times.
    expect(favouriteScore(100, 2, 68)).toBeGreaterThan(favouriteScore(93, 68, 68));
  });

  it('does not let a few plays outweigh the rating while history is thin', () => {
    // Logic on 15 Nov: a 96 played once below 82s played four times.
    expect(favouriteScore(96, 1, 10)).toBeGreaterThan(favouriteScore(82, 4, 10));
    expect(favouriteScore(96, 1, 4)).toBe(96);
  });

  it('keeps an unrated but much played track in the running', () => {
    expect(favouriteScore(null, 150, 200)).toBeGreaterThan(favouriteScore(70, 0, 200));
  });
});

describe('discover, beyond the obvious', () => {
  it('notices when titles in capitals score higher', () => {
    const facts = library().map((f, i) => (i % 3 === 0 ? { ...f, title: `LOUD ${i}`, score: f.score + 12 } : { ...f, title: `Quiet ${i}` }));
    const caps = discover(facts, { limit: 40 }).find((f) => f.key === 'title:caps');
    expect(caps?.headline).toMatch(/^Songs titled in capitals average \d+, \d+ points above the rest$/);
  });

  it('finds whose music the gut overrates', () => {
    // Considered scores as they are; the quick gut score runs 15 high for artist0 only.
    const facts = library().map((f) => ({
      ...f,
      axes: { arrangement: 8, sound: 8, songwriting: 8, lyrics: 8, performance: 8, originality: null },
      gut: f.score + (f.credits[0]!.id === 'artist0' ? 15 : 0) + ((Number(f.id.slice(1)) % 5) - 2),
    }));
    const gut = discover(facts, { limit: 40 }).find((f) => f.key === 'gut:artist:artist0');
    expect(gut?.headline).toBe('Your gut overrates Artist0');
  });
});


describe('playlists from findings', () => {
  it('offers a playlist of a high-scoring group, as a definition the query page accepts', () => {
    const rango = discover(library(), { limit: 30 }).find((f) => f.key === 'credit:production:rango:producer')!;
    const encoded = new URL(rango.playlist!, 'https://x').searchParams.get('d')!;
    const definition = decodeDefinition(encoded);
    expect(definition).toMatchObject({ entity: 'recording', where: { field: 'producer', op: 'eq', value: 'Rango' } });
    expect(definitionSchema.safeParse(definition).success).toBe(true);
  });

  it('offers none for the low end', () => {
    expect(discover(library(), { limit: 30 }).filter((f) => f.tone === 'down').every((f) => !f.playlist)).toBe(true);
  });
});

describe('telling patterns from chance', () => {
  it('gives the usual p-values', () => {
    expect(pValue(1.96, Infinity)).toBeCloseTo(0.05, 3);
    // Few degrees of freedom: the same t is weaker evidence.
    expect(pValue(1.96, 4)).toBeGreaterThan(0.1);
    expect(pValue(0, 10)).toBeCloseTo(1, 5);
  });

  it('keeps what survives Benjamini–Hochberg across every test run', () => {
    // Out of 100 tests, 0.0004 clears 1/100 × 0.1; 0.03 alone would not.
    expect(discoveries([0.0004, 0.03], 100)).toEqual([true, false]);
    // The same 0.03 among just two tests does.
    expect(discoveries([0.0004, 0.03], 2)).toEqual([true, true]);
  });

  it('finds nothing in a big library of noise, however many producers it has', () => {
    const rand = random(11);
    const noise: TrackFact[] = library().flatMap((f, copy) =>
      Array.from({ length: 6 }, (_, k) => ({
        ...f,
        id: `${f.id}-${copy}-${k}`,
        title: `Song ${copy}-${k}`,
        albumId: `album-${(copy * 6 + k) % 60}`,
        score: 60 + rand() * 40,
        lengthMs: null,
        ratedAt: null,
        credits: [credit(`artist${k}`, 'primary'), credit(`prod${Math.floor(rand() * 120)}`, 'producer')],
      })),
    );
    expect(noise.length).toBe(480);
    // Tested one at a time, as before the correction, noise does throw up "patterns".
    const producers = new Map<string, number[]>();
    for (const f of noise) producers.set(f.credits[1]!.id, [...(producers.get(f.credits[1]!.id) ?? []), f.score]);
    const naive = [...producers].filter(([id, scores]) => {
      if (scores.length < 4) return false;
      const { diff, t } = separation(scores, noise.filter((f) => f.credits[1]!.id !== id).map((f) => f.score));
      return Math.abs(diff) >= 3 && Math.abs(t) >= 2;
    });
    expect(naive.length).toBeGreaterThan(0);
    // With the correction, none of it is presented as clear; at most a hunch.
    const found = discover(noise, { limit: 40 }).filter((f) => f.p !== undefined);
    expect(found.filter((f) => f.confidence === 'clear')).toEqual([]);
    expect(found.every((f) => f.confidence === 'hunch')).toBe(true);
  });
});

describe('tempo and reach', () => {
  it('finds that fast songs score higher, and lesser-known ones', () => {
    const facts = library().map((f, i) => ({
      ...f,
      lengthMs: null,
      credits: [credit('solo', 'primary')],
      bpm: i % 2 === 0 ? 160 : 110,
      listeners: i % 2 === 0 ? 300 : 30000,
      score: (i % 2 === 0 ? 92 : 72) + (i % 5),
    }));
    const labels = discover(facts, { limit: 20 }).map((f) => f.headline);
    expect(labels.some((t) => t.includes('Fast songs'))).toBe(true);
    expect(labels.some((t) => t.includes('fewer than 1,000 people'))).toBe(true);
  });
});

describe('the odd one out on a compilation', () => {
  it('measures each song against the whole album on its page, not the few from its own first album', () => {
    // Twelve songs: six from another album (one of them the 82), six first
    // out here (one of them a 98). Against its own five the 82 stands out;
    // against all eleven others, with a 98 among them, it does not.
    const base = library()[0]!;
    const song = (i: number, score: number, albumId: string): TrackFact => ({ ...base, id: `c${i}`, title: `Song ${i}`, score, albumId, extra: albumId !== 'compilation' });
    const facts = [
      song(0, 82, 'older'),
      ...[67, 66, 68, 67, 66].map((s, i) => song(i + 1, s, 'older')),
      ...[98, 70, 85, 60, 75, 72].map((s, i) => song(i + 6, s, 'compilation')),
    ];
    const odd = (opts: { albumId?: string }) => discover(facts, { limit: 40, ...opts }).filter((f) => f.kind === 'odd').map((f) => f.key);
    expect(odd({ albumId: 'compilation' })).not.toContain('odd:c0');
  });
});

describe('favourites with songs not on streaming', () => {
  it('ranks a song that could not be played by the plays of songs rated like it, not by none', async () => {
    const { rankFavourites } = await import('./catalogue');
    const song = (title: string, score: number, plays: number, off_streaming = false) => ({ title, quality_score: score, personal_score: score, plays, off_streaming });
    const tracks = [
      // A full history: songs rated in the 90s are played a lot.
      song('Top A', 95, 80),
      song('Top B', 92, 70),
      song('Top C', 90, 60),
      song('Middling', 75, 40),
      song('Fine', 78, 45),
      song('Okay', 72, 30),
      song('Griptape', 93, 0, true),
    ];
    const order = rankFavourites(tracks).map((t) => t.title);
    // Judged on none, a 93 with 0 plays would sit below every 70-something played 30 times.
    expect(order.indexOf('Griptape')).toBeLessThan(order.indexOf('Middling'));
    expect(order.slice(0, 4)).toContain('Griptape');
    // A streamable song never played is still judged on that: below a song rated a point
    // lower but played a lot, though its rating keeps it above the 70s.
    const unplayed = rankFavourites([...tracks.slice(0, 6), song('Skipped', 93, 0)]).map((t) => t.title);
    expect(unplayed.indexOf('Skipped')).toBeGreaterThan(unplayed.indexOf('Top B'));
    expect(unplayed.indexOf('Skipped')).toBeLessThan(unplayed.indexOf('Middling'));
  });
});
