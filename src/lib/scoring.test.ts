import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { insert, migratedDb, seedLibrary } from '../test/db';
import { ALBUM_KEYS, CRAFT_KEYS, DEFAULT_WEIGHTS, calibrate, computeScores, convert, levelGap, outliers, rank, smallPart, type Weights, weakWeight } from './scoring';
import { activateVersion, activeWeights, saveWeights, scoreInputs, weightsForm, weightsVersions } from './weights';
import { rebuildGutConversions } from './gut-calibration';
import { albumScores } from './album-scores';

let db: DatabaseSync;

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
});

/** Deterministic, so a failure reproduces. */
function prng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RECORDINGS = ['a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'c1'];
const ALBUMS = ['rg-a', 'rg-b', 'rg-c'];

/** Random rating history in the shapes the app can write. */
function randomRatings(random: () => number) {
  const half = () => Math.round(random() * 20) / 2;
  const maybe = (p: number) => (random() < p ? half() : null);
  let clock = Date.parse('2026-02-01T00:00:00Z');
  const rows = [];
  for (let i = 0; i < 40; i++) {
    const album = random() < 0.3;
    const entity_id = album ? ALBUMS[Math.floor(random() * ALBUMS.length)]! : RECORDINGS[Math.floor(random() * RECORDINGS.length)]!;
    const keys = album ? ALBUM_KEYS : CRAFT_KEYS;
    const axes: Record<string, number | null> = Object.fromEntries(keys.map((k) => [k, maybe(0.5)]));
    // Some rows from before production split into arrangement and sound.
    if (!album && random() < 0.35) {
      delete axes.arrangement;
      delete axes.sound;
      axes.production = maybe(0.6);
    }
    const detailed = Object.values(axes).some((v) => v !== null);
    const gut = detailed ? maybe(0.6) : half();
    clock += 60_000;
    rows.push({
      id: `rand-${i}`,
      user_id: 'u-owner',
      entity_type: album ? 'release_group' : 'recording',
      entity_id,
      depth: detailed ? 'detailed' : 'gut',
      gut_score: gut,
      impact: maybe(0.3),
      rated_at: new Date(clock).toISOString(),
      ...axes,
    });
  }
  return rows;
}

function randomWeights(random: () => number): Weights {
  const axis = () => Math.round(random() * 12) / 4;
  const craft = Object.fromEntries(CRAFT_KEYS.map((k) => [k, axis()])) as Weights['craft'];
  const album = Object.fromEntries(ALBUM_KEYS.map((k) => [k, axis()])) as Weights['album'];
  craft.songwriting ||= 1; // The form rejects all-zero groups.
  album.cohesion ||= 1;
  const tracks = Math.round(random() * 20) / 20;
  return {
    craft,
    album,
    release: {
      tracks,
      album_axes: 1 - tracks,
      trim_lowest: random() < 0.5,
      outlier_gap: 10 + 5 * Math.floor(random() * 7),
      harshness: Math.floor(random() * 9) / 2,
      interlude: Math.round(random() * 20) / 20,
      length: random() < 0.3 ? 0 : Math.round(random() * 20) / 20,
    },
    calibration: { evidence: 1 + Math.floor(random() * 30) },
  };
}

/** Some tracks get a length, and some are marked interludes or skits. */
function randomKindsAndLengths(random: () => number) {
  for (const id of RECORDINGS) {
    if (random() < 0.8) db.prepare(`UPDATE recording SET length_ms = ? WHERE id = ?`).run(Math.round(30_000 + random() * 400_000), id);
    const roll = random();
    const kind = roll < 0.15 ? 'skit' : roll < 0.4 ? 'interlude' : roll < 0.5 ? 'song' : null;
    if (kind) insert(db, 'recording_kind', [{ recording_id: id, kind }]);
  }
}

function viewScores(view: 'v_recording_score' | 'v_release_score', key: string) {
  const rows = db
    .prepare(`SELECT ${key} AS id, quality_score, personal_score FROM ${view} WHERE user_id = 'u-owner'`)
    .all() as { id: string; quality_score: number; personal_score: number }[];
  return new Map(rows.map((r) => [r.id, { quality: r.quality_score, personal: r.personal_score }]));
}

describe('preview scoring matches the SQL views', () => {
  for (const seed of Array.from({ length: 40 }, (_, i) => i + 1)) {
    it(`seed ${seed}`, async () => {
      const random = prng(seed);
      insert(db, 'rating', randomRatings(random));
      if (seed > 1) randomKindsAndLengths(random);
      const weights = seed === 1 ? DEFAULT_WEIGHTS : randomWeights(random);
      await saveWeights('u-owner', weights);
      // The kept gut conversions, as the cron leaves them (saving the defaults over none saves nothing).
      await rebuildGutConversions('u-owner');

      const preview = computeScores(await scoreInputs('u-owner'), weights);
      const calibration = db.prepare(`SELECT gut_offset, sample_size FROM v_gut_calibration WHERE user_id = 'u-owner'`).get() as {
        gut_offset: number;
        sample_size: number;
      };
      expect(preview.offset).toBeCloseTo(calibration.gut_offset, 9);
      expect(preview.samples).toBe(calibration.sample_size);

      for (const [view, key, mine] of [
        ['v_recording_score', 'recording_id', preview.recordings],
        ['v_release_score', 'release_group_id', preview.albums],
      ] as const) {
        const sql = viewScores(view, key);
        expect([...mine.keys()].sort()).toEqual([...sql.keys()].sort());
        for (const [id, score] of sql) {
          expect(mine.get(id)!.quality, `${id} quality`).toBeCloseTo(score.quality, 9);
          expect(mine.get(id)!.personal, `${id} personal`).toBeCloseTo(score.personal, 9);
        }
      }

      // albumScores works v_release_score out from its parts: the same albums, scores and counts.
      const kept = await albumScores('u-owner');
      const view = db
        .prepare(`SELECT release_group_id AS id, quality_score, personal_score, rated_track_count, track_count FROM v_release_score WHERE user_id = 'u-owner'`)
        .all() as { id: string; quality_score: number; personal_score: number; rated_track_count: number; track_count: number }[];
      expect(Object.keys(kept).sort()).toEqual(view.map((v) => v.id).sort());
      for (const v of view) {
        expect(kept[v.id]!.quality, `${v.id} album quality`).toBeCloseTo(v.quality_score, 9);
        expect(kept[v.id]!.personal, `${v.id} album personal`).toBeCloseTo(v.personal_score, 9);
        expect(kept[v.id]!.rated, `${v.id} rated`).toBe(v.rated_track_count);
        expect(kept[v.id]!.tracks, `${v.id} tracks`).toBe(v.track_count);
      }
    });
  }
});

describe('gut calibration in layers', () => {
  // Pairs: each song rated by gut 8 and in detail. Artist X runs 1 higher than the rest.
  const pair = (gut: number | null, craft: number | null) => ({ gut, impact: null, songwriting: craft });
  const w = (evidence: number): Weights => ({
    ...DEFAULT_WEIGHTS,
    craft: { arrangement: 0, sound: 0, songwriting: 1, lyrics: 0, performance: 0, originality: 0 },
    calibration: { evidence },
  });
  const inputs = {
    recordings: { x1: pair(8, 9), x2: pair(8, 9), x3: pair(8, 9), y1: pair(8, 8), y2: pair(8, 8), y3: pair(8, 8) },
    artists: { x1: 'X', x2: 'X', x3: 'X', y1: 'Y', y2: 'Y', y3: 'Y' } as Record<string, string>,
    genres: { x1: ['rap'], x2: ['rap'], x3: ['rap'], y1: ['rap'], y2: ['rap'], y3: ['rap'] } as Record<string, string[]>,
    albums: {},
    canonical: {},
  };

  it('learns from each song’s current rating only, and not from a slip', () => {
    // Rated again by gut alone: its earlier detail no longer counts.
    const regut = { ...inputs, recordings: { ...inputs.recordings, y1: pair(8, null) } };
    expect(calibrate(regut, w(5)).samples).toBe(5);
    // Bread Song: gut 10, detailed 0, autosaved mid-change. Ignored.
    const slip = { ...inputs, recordings: { ...inputs.recordings, b: pair(10, 0) }, artists: { ...inputs.artists, b: 'X' } };
    expect(calibrate(slip, w(5)).samples).toBe(6);
    expect(calibrate(slip, w(5)).artists.X!.gap).toBeCloseTo(calibrate(inputs, w(5)).artists.X!.gap);
  });


  it('gives the artist its own gap, by how much evidence it has', () => {
    const cal = calibrate(inputs, w(3));
    // Overall +0.5; X is +0.5 beyond it on three songs, kept at 3 / (3 + 3).
    // (Evidence 3 also pulls gut 8's level toward the overall +0.5, which it is.)
    expect(cal.artists.X!.gap).toBeCloseTo(0.25);
    expect(cal.artists.Y!.gap).toBeCloseTo(-0.25);
    expect(convert(cal, 8, 'X', ['rap']).offset).toBeGreaterThan(convert(cal, 8, 'Y', ['rap']).offset);
    // More evidence needed: the artist counts for less.
    expect(Math.abs(calibrate(inputs, w(30)).artists.X!.gap)).toBeLessThan(0.05);
  });

  it('lets genres explain only what the artist leaves', () => {
    // Every song is rap: once X and Y are accounted for, rap has nothing left.
    expect(calibrate(inputs, w(1)).genres.rap!.gap).toBeCloseTo(0, 1);
  });

  it('converts a new gut rating at once, as the full rebuild would', async () => {
    // a1 and a2 (Xavier) rated both ways, 1 above their gut; then a3 by gut alone.
    for (const [id, at] of [['a1', '01'], ['a2', '02']] as const) {
      insert(db, 'rating', [{ id: `d-${id}`, user_id: 'u-owner', entity_type: 'recording', entity_id: id, depth: 'detailed', gut_score: 7, songwriting: 8, rated_at: `2031-01-${at}T00:00:00.000Z` }]);
    }
    await rebuildGutConversions('u-owner');
    const { addRating } = await import('./ratings');
    const none = { arrangement: null, sound: null, songwriting: null, lyrics: null, performance: null, originality: null, sequencing: null, cohesion: null, ambition: null };
    await addRating('u-owner', { entity_type: 'recording', entity_id: 'a3', gut_score: 6, impact: null, impact_note: null, not_applicable: [], ...none });
    const kept = db.prepare(`SELECT gut_offset FROM gut_conversion WHERE user_id = 'u-owner' AND recording_id = 'a3'`).get() as { gut_offset: number } | undefined;
    expect(kept).toBeDefined();
    const full = computeScores(await scoreInputs('u-owner'), await activeWeights('u-owner'));
    const view = viewScores('v_recording_score', 'recording_id').get('a3')!;
    expect(view.quality).toBeCloseTo(full.recordings.get('a3')!.quality, 9);
  });

  it('falls back to the general gap for an artist and genre it has never seen', () => {
    const cal = calibrate(inputs, w(5));
    expect(convert(cal, 8, 'Z', ['jazz']).offset).toBeCloseTo(levelGap(cal, 8));
  });
});

describe('production split into arrangement and sound', () => {
  it('scores a rating and weights saved before the split exactly as before', async () => {
    // Old formula: (2 × production 6 + 1 × songwriting 8) / 3.
    insert(db, 'weights', [{ id: 'w-old', user_id: 'u-owner', version: 1, active: 1, payload_json: JSON.stringify({ craft: { production: 2, songwriting: 1 } }) }]);
    insert(db, 'rating', [{ id: 'old', user_id: 'u-owner', entity_type: 'recording', entity_id: 'a1', depth: 'detailed', production: 6, songwriting: 8, rated_at: '2030-01-01T00:00:00.000Z' }]);
    const sql = db.prepare(`SELECT quality_score FROM v_recording_score WHERE recording_id = 'a1'`).get() as { quality_score: number };
    expect(sql.quality_score).toBeCloseTo((10 * (2 * 6 + 8)) / 3, 9);
    const weights = await activeWeights('u-owner');
    expect(weights.craft).toMatchObject({ arrangement: 1, sound: 1, songwriting: 1 });
    expect(computeScores(await scoreInputs('u-owner'), weights).recordings.get('a1')!.quality).toBeCloseTo(sql.quality_score, 9);
  });

  it('scores the two halves on their own once given', () => {
    insert(db, 'rating', [{ id: 'new', user_id: 'u-owner', entity_type: 'recording', entity_id: 'a1', depth: 'detailed', arrangement: 4, sound: 8, rated_at: '2030-01-01T00:00:00.000Z' }]);
    const sql = db.prepare(`SELECT quality_score FROM v_recording_score WHERE recording_id = 'a1'`).get() as { quality_score: number };
    expect(sql.quality_score).toBeCloseTo(60, 9);
  });
});

describe('ranking', () => {
  it('orders best first, ties by id', () => {
    const scores = new Map([
      ['b', { quality: 50, personal: 60 }],
      ['a', { quality: 50, personal: 50 }],
      ['c', { quality: 70, personal: 70 }],
    ]);
    expect(rank(scores, 'quality')).toEqual(['c', 'a', 'b']);
    expect(rank(scores, 'personal')).toEqual(['c', 'b', 'a']);
  });

  it('leaves out the lowest track only when it is a small part of the album', async () => {
    // Album A's canonical tracks: a1 90, a2 70, a3 50 (the deluxe-only a4 is excluded).
    // Plain means, weak songs not counted harder, to see the leaving out alone.
    const plain = { ...DEFAULT_WEIGHTS, release: { ...DEFAULT_WEIGHTS.release, harshness: 0 } };
    const untrimmed = { ...plain, release: { ...plain.release, trim_lowest: false } };
    // Lengths unknown: each is a third of its three tracks, so none is left out.
    let inputs = await scoreInputs('u-owner');
    expect(computeScores(inputs, plain).albums.get('rg-a')!.quality).toBeCloseTo(70);
    // A short a3 on a long album: 100 s of 1,300 s, under 15%, so left out.
    db.exec(`UPDATE recording SET length_ms = CASE id WHEN 'a3' THEN 100000 ELSE 600000 END WHERE id IN ('a1', 'a2', 'a3')`);
    inputs = await scoreInputs('u-owner');
    const trimmed = computeScores(inputs, plain).albums.get('rg-a')!;
    expect(trimmed.quality).toBeCloseTo(80);
    expect(trimmed.ratedTracks).toBe(3);
    expect(computeScores(inputs, untrimmed).albums.get('rg-a')!.quality).toBeCloseTo(70);
    // The view agrees.
    expect((db.prepare(`SELECT quality_score FROM v_release_score WHERE release_group_id = 'rg-a' AND user_id = 'u-owner'`).get() as { quality_score: number }).quality_score).toBeCloseTo(80);
    // Long enough to matter (a third of the album): kept.
    db.exec(`UPDATE recording SET length_ms = 600000 WHERE id = 'a3'`);
    expect(computeScores(await scoreInputs('u-owner'), plain).albums.get('rg-a')!.quality).toBeCloseTo(70);
    // The view, at the default harshness, as the twin works it out.
    expect((db.prepare(`SELECT quality_score FROM v_release_score WHERE release_group_id = 'rg-a' AND user_id = 'u-owner'`).get() as { quality_score: number }).quality_score).toBeCloseTo(
      computeScores(await scoreInputs('u-owner'), DEFAULT_WEIGHTS).albums.get('rg-a')!.quality!,
    );
  });

  it('pulls an album down harder for its weak songs, and leaves one without any alone', async () => {
    // Album A: 90, 70, 50. The 50 is 20 under 70: at harshness 2 it counts 1 + 2 × 20 / 30 times.
    const inputs = await scoreInputs('u-owner');
    const at = (harshness: number) =>
      computeScores(inputs, { ...DEFAULT_WEIGHTS, release: { ...DEFAULT_WEIGHTS.release, harshness } }).albums.get('rg-a')!.quality!;
    expect(at(0)).toBeCloseTo(70);
    expect(at(2)).toBeCloseTo((90 + 70 + (7 / 3) * 50) / (2 + 7 / 3));
    expect(at(4)).toBeLessThan(at(2));
    expect(weakWeight(85, 4)).toBe(1);
    expect(weakWeight(40, 2)).toBe(3);
  });

  it('counts a track of unknown length as one of the album’s tracks', () => {
    expect(smallPart([undefined], { ms: null, tracks: 12 })).toBe(true);
    expect(smallPart([undefined], { ms: null, tracks: 4 })).toBe(false);
    expect(smallPart([180_000], { ms: 3_600_000, tracks: 15 })).toBe(true);
    expect(smallPart([240_000], { ms: 900_000, tracks: 4 })).toBe(false);
    // Songs together: two of three minutes on a 40-minute album is 15%, not under it.
    expect(smallPart([180_000, 180_000], { ms: 2_400_000, tracks: 12 })).toBe(false);
  });

  describe('odd songs out', () => {
    const album = (qs: number[]) => qs.map((q, i) => ({ id: `t${i}`, q, length: 200_000 }));

    it('leaves out one bad song on an otherwise good album', () => {
      const songs = album([90, 90, 85, 90, 95, 88, 92, 90, 87, 60]);
      expect([...outliers(songs)]).toEqual(['t9']);
    });

    it('keeps bad songs that are a fair part of the album: that is what it is like', () => {
      // Four of sixteen far below the middle (60): a quarter of it, not outliers.
      const songs = album([60, 60, 65, 55, 60, 70, 60, 65, 55, 60, 60, 15, 20, 20, 25, 82]);
      expect(outliers(songs).has('t11')).toBe(false);
      // The lone song far above the rest is.
      expect([...outliers(songs)]).toEqual(['t15']);
    });

    it('judges each side on its own: a lone low and a lone high both go', () => {
      const songs = album([60, 55, 60, 50, 60, 55, 60, 30, 85, 55]);
      expect([...outliers(songs)].sort()).toEqual(['t7', 't8']);
    });

    it('measures the share among the songs rated, not the whole album', () => {
      // Four far below of sixteen rated: a quarter, kept, however long the album.
      const songs = album([76, 80, 75, 78, 76, 72, 80, 77, 74, 79, 76, 75, 21, 41, 56, 17]);
      expect(outliers(songs).size).toBe(0);
    });

    it('leaves nothing out of a steady album', () => {
      expect(outliers(album([80, 75, 85, 70, 80, 90, 75])).size).toBe(0);
    });
  });
});

describe('weights versions', () => {
  const form = (overrides: Record<string, string> = {}) => ({
    arrangement: '0.5',
    sound: '0.5',
    songwriting: '1',
    lyrics: '1',
    performance: '1',
    sequencing: '1',
    cohesion: '1',
    ambition: '1',
    tracks_share: '70',
    trim_lowest: 'on',
    ...overrides,
  });

  it('parses the form, deriving the album share from the tracks share', () => {
    const parsed = weightsForm.parse(form({ lyrics: '2.5', tracks_share: '60', trim_lowest: '' }));
    expect(parsed.craft.lyrics).toBe(2.5);
    expect(parsed.release).toEqual({ tracks: 0.6, album_axes: 0.4, trim_lowest: false, outlier_gap: 20, interlude: 0.5, length: 0, harshness: 2 });
    expect(weightsForm.parse(form({ length_share: '40', interlude_share: '25' })).release).toMatchObject({ length: 0.4, interlude: 0.25 });
  });

  it('rejects a group with every weight at zero, and off-step values', () => {
    expect(weightsForm.safeParse(form({ arrangement: '0', sound: '0', songwriting: '0', lyrics: '0', performance: '0', originality: '0' })).success).toBe(false);
    expect(weightsForm.safeParse(form({ lyrics: '1.1' })).success).toBe(false);
    expect(weightsForm.safeParse(form({ lyrics: '4' })).success).toBe(false);
    expect(weightsForm.safeParse(form({ tracks_share: '101' })).success).toBe(false);
  });

  it('saving adds a version and makes it active; switching back replays the old one', async () => {
    const lyricsHeavy = weightsForm.parse(form({ lyrics: '3' }));
    const productionHeavy = weightsForm.parse(form({ sound: '3' }));
    expect(await saveWeights('u-owner', lyricsHeavy)).toBe(1);
    expect(await saveWeights('u-owner', productionHeavy)).toBe(2);
    expect((await activeWeights('u-owner')).craft.sound).toBe(3);

    const versions = await weightsVersions('u-owner');
    expect(versions.map((v) => [v.version, v.active])).toEqual([
      [2, true],
      [1, false],
    ]);

    expect(await activateVersion('u-owner', versions[1]!.id)).toBe(true);
    expect((await activeWeights('u-owner')).craft.lyrics).toBe(3);
    // The views follow the active version.
    const row = db.prepare(`SELECT w_lyrics FROM v_active_weights WHERE user_id = 'u-owner'`).get() as { w_lyrics: number };
    expect(row.w_lyrics).toBe(3);
  });

  it('saving the active weights again adds nothing', async () => {
    const w = weightsForm.parse(form({ lyrics: '2' }));
    await saveWeights('u-owner', w);
    await saveWeights('u-owner', w);
    expect(await weightsVersions('u-owner')).toHaveLength(1);
  });

  it('cannot activate another user’s version', async () => {
    await saveWeights('u-friend', weightsForm.parse(form({ lyrics: '2' })));
    const [friends] = await weightsVersions('u-friend');
    expect(await activateVersion('u-owner', friends!.id)).toBe(false);
  });
});
