/**
 * How much of what a search finds is the listener's own: what they rate
 * highest and play most, lately above all. Search (search.ts) adds it to
 * how well a name answers what was typed, so that of everything it could
 * mean, what they are likeliest after comes first.
 *
 * Worths are in points beside the name's fit (search-text.ts FIT: 100 for
 * the very name, 56 for words begun): enough to choose between names that
 * answer about as well, and to put a favourite half typed over a stranger
 * typed whole.
 */

import { env } from 'cloudflare:workers';
import { albumScores, type AlbumScores } from './album-scores';
import { artistRank } from './artist-rank';
import { recordingScoreMap } from './catalogue';
import { byDay } from './library-cache';
import { ENJOY } from './rank-anchor';
import { rosterScores } from './roster';

/** A play in the last this many days counts for LATELY plays: what is on now is likelier than what was once. */
const LATELY_DAYS = 45;
const LATELY = 5;
/** How many of each are kept: past them, too little played to tell apart. */
const KEPT = 1500;

/** Plays, with late ones counting for more, by id; and the albums most on lately, most first. */
export interface Listening {
  artists: Record<string, number>;
  albums: Record<string, number>;
  songs: Record<string, number>;
  onRepeat: string[];
}

const NONE: Listening = { artists: {}, albums: {}, songs: {}, onRepeat: [] };

/** Ids one statement takes at once, as one bound list. */
const CHUNK = 2000;

/**
 * What a user listens to, worked out once a day (every counted play, about
 * 70,000 rows, then the credits and albums of the songs heard): a day's
 * listening late hardly moves it.
 */
export async function listening(userId: string | null, now = new Date()): Promise<Listening> {
  if (!userId) return NONE;
  return byDay(`listening:v1:${userId}`, async () => {
    const since = new Date(now.getTime() - LATELY_DAYS * 86_400_000).toISOString();
    const { results: heard } = await env.DB.prepare(
      `SELECT recording_id AS id, count(*) AS plays, sum(played_at >= ?2) AS lately FROM play
       WHERE user_id = ?1 AND counted = 1 AND recording_id IS NOT NULL GROUP BY recording_id`,
    )
      .bind(userId, since)
      .all<{ id: string; plays: number; lately: number }>();
    if (heard.length === 0) return NONE;
    const songs = new Map(heard.map((h) => [h.id, h.plays + (LATELY - 1) * h.lately]));
    const lately = new Map(heard.map((h) => [h.id, h.lately]));
    const artists = new Map<string, number>();
    const albums = new Map<string, number>();
    const latelyOn = new Map<string, number>();
    const add = (to: Map<string, number>, id: string, n: number) => void to.set(id, (to.get(id) ?? 0) + n);
    for (let i = 0; i < heard.length; i += CHUNK) {
      const ids = JSON.stringify(heard.slice(i, i + CHUNK).map((h) => h.id));
      const [by, on] = await env.DB.batch<{ song: string; id: string }>([
        env.DB.prepare(
          `SELECT j.value AS song, c.artist_id AS id FROM json_each(?1) j
           JOIN artist_credit c ON c.entity_type = 'recording' AND c.entity_id = j.value AND c.role = 'primary'`,
        ).bind(ids),
        env.DB.prepare(
          `SELECT DISTINCT j.value AS song, x.release_group_id AS id FROM json_each(?1) j
           JOIN track t ON t.recording_id = j.value JOIN release x ON x.id = t.release_id`,
        ).bind(ids),
      ]);
      for (const r of by!.results) add(artists, r.id, songs.get(r.song)!);
      for (const r of on!.results) {
        add(albums, r.id, songs.get(r.song)!);
        if (lately.get(r.song)) add(latelyOn, r.id, lately.get(r.song)!);
      }
    }
    const most = (of: Map<string, number>, limit = KEPT) => [...of].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).slice(0, limit);
    return {
      artists: Object.fromEntries(most(artists)),
      albums: Object.fromEntries(most(albums)),
      songs: Object.fromEntries(most(songs)),
      onRepeat: most(latelyOn, 60).map(([id]) => id),
    };
  }, now);
}

/** 0 for never played, rising by the doubling to 14 at some three thousand plays. Pure. */
export const forPlays = (plays: number) => Math.min(14, 1.2 * Math.log2(1 + plays));

/** 0 at a score of 50, rising to 16 at 100; under 50 it counts against, to -6: heard, and not wanted again. Pure. */
export const forScore = (score: number) => (score >= 50 ? (16 * Math.min(100, score) - 800) / 50 : Math.max(-6, (score - 50) / 5));

export interface Taste {
  /** Points for what is the listener's; 0 for a stranger. */
  artist(id: string): number;
  /** `by` is the ids it is credited to: an artist they love lends some to what they have not heard yet. */
  album(id: string, by?: string[]): number;
  song(id: string, by?: string[]): number;
  /** Artists they have rated a song of, or play. */
  knows(artistId: string): boolean;
  /** The ids there is anything to say for, for the index to hand over first. */
  artists: string[];
  songs: string[];
  albums: string[];
}

export async function tasteOf(userId: string | null): Promise<Taste> {
  const [{ scored, mean }, albums, songs, played] = await Promise.all([
    rosterScores(userId),
    albumScores(userId) as Promise<AlbumScores>,
    userId ? recordingScoreMap(userId) : Promise.resolve(new Map<string, { quality_score: number | null }>()),
    listening(userId),
  ]);
  const artist = (id: string) => {
    const s = scored[id];
    return (s ? forScore(artistRank(s[0], s[1], mean ?? ENJOY)) + Math.min(6, Math.log2(1 + s[1])) : 0) + forPlays(played.artists[id] ?? 0);
  };
  const lent = (by: string[]) => 0.25 * Math.max(0, ...by.map(artist));
  return {
    artist,
    album(id, by = []) {
      const s = albums[id];
      // A single that only borrows its album's score is not rated for itself.
      return (s ? forScore(s.quality) + (s.own && s.quality >= 50 ? 6 : 0) : 0) + forPlays(played.albums[id] ?? 0) + lent(by);
    },
    song(id, by = []) {
      const score = songs.get(id)?.quality_score;
      return (score == null ? 0 : forScore(score) + (score >= 50 ? 4 : 0)) + forPlays(played.songs[id] ?? 0) + lent(by);
    },
    knows: (id) => id in scored || id in played.artists,
    artists: [...new Set([...Object.keys(scored), ...Object.keys(played.artists)])],
    songs: Object.keys(played.songs),
    albums: Object.keys(played.albums),
  };
}
