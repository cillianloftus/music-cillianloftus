/**
 * Today: one playlist made fresh each morning, on the site (/today) and on
 * Spotify ("Today", replaced in place). A mix of everything: songs he
 * loves and has not played lately, songs played often and never rated,
 * anniversaries (albums out on this date, birthdays) he is likely to like,
 * new music, and unrated songs predicted to suit him (predict.ts). About
 * three hours of what Spotify can play; songs he has only as his own files
 * join on the site, up to an hour more.
 *
 * assemble() is pure and tested; buildToday() gathers the candidates (once
 * a day, in the night's tasks, or on the first visit of a day if they did
 * not run) and keeps the result in app_setting.
 */

import { env } from 'cloudflare:workers';
import { trackFacts } from './discover';
import { predictionModel, modelAccuracy, predictedScores } from './prediction';
import { playedUnrated } from './queue';
import { apart } from './apart';
import { todayIn } from './today';
import { seeded } from './home-feed';
import { todayCover, uploadTodayCover, type TodayCover } from './today-cover';

export type Pool = 'liked' | 'played' | 'anniversary' | 'new' | 'predicted';

/** Each pool's share of the Spotify time, before any runs short. */
export const SHARES: Record<Pool, number> = { liked: 0.3, played: 0.15, anniversary: 0.2, new: 0.15, predicted: 0.2 };
/** Three hours (Cillian, 15 Dec; it was two). */
const SPOTIFY_MS = 3 * 60 * 60 * 1000;
const LOCAL_MS = 60 * 60 * 1000;
/** A song of unknown length counts as this long. */
const TYPICAL_MS = 210_000;

export interface Candidate {
  id: string;
  /** For keeping one artist from crowding it. */
  artist: string;
  album: string | null;
  ms: number | null;
  /** Spotify can play it. */
  spotify: boolean;
  /** He has it as his own file. */
  local: boolean;
  pool: Pool;
  why: string;
  /** Higher first, within its pool. */
  rank: number;
  predicted: number | null;
}

export interface TodaySong {
  id: string;
  pool: Pool;
  why: string;
  predicted: number | null;
  /** Only on the site: no Spotify copy. */
  localOnly: boolean;
}

/**
 * A song's note as it reads now: the list is made at four in the morning,
 * and a song rated since is no longer "not rated yet". The predicted score
 * is left out either way: the row shows it (≈) in the score's place, or
 * shows the real score.
 */
export function noteNow(why: string, ratedSince: boolean): string {
  const bare = why.replace(/(?:\s*·\s*|;\s*)predicted \d+$/, '');
  if (!ratedSince) return bare === 'Not rated yet' ? 'Not rated yet, predicted to suit you' : bare;
  if (bare === 'Not rated yet') return 'Rated today';
  return bare.replace(/, not rated yet$/, ', rated today');
}

/**
 * The day's list from the candidates: each pool fills toward its share of
 * the three hours, the one furthest behind its share choosing next, so the
 * pools come interleaved; a pool that runs dry leaves its time to the
 * rest. No song twice, no more than three by one artist or two from one
 * album, and no artist twice in a row. The order within a pool is its
 * rank, shaken a little by the day, so the same candidates make a
 * different list tomorrow.
 */
export function assemble(
  candidates: Candidate[],
  { seed, spotifyMs = SPOTIFY_MS, localMs = LOCAL_MS, perArtist = 3, perAlbum = 2 }: { seed: string; spotifyMs?: number; localMs?: number; perArtist?: number; perAlbum?: number },
): Candidate[] {
  const random = seeded(seed);
  const pools = new Map<Pool, Candidate[]>();
  for (const c of candidates) {
    if (!c.spotify && !c.local) continue;
    pools.set(c.pool, [...(pools.get(c.pool) ?? []), c]);
  }
  for (const [pool, list] of pools) {
    const jitter = new Map(list.map((c) => [c.id, c.rank + random() * 6]));
    pools.set(pool, list.sort((a, b) => jitter.get(b.id)! - jitter.get(a.id)!));
  }
  const used = new Map<Pool, number>();
  const seen = new Set<string>();
  const byArtist = new Map<string, number>();
  const byAlbum = new Map<string, number>();
  const out: Candidate[] = [];
  let spotify = 0;
  let local = 0;
  const fits = (c: Candidate) =>
    !seen.has(c.id) && (byArtist.get(c.artist) ?? 0) < perArtist && (!c.album || (byAlbum.get(c.album) ?? 0) < perAlbum) && (c.spotify || local + (c.ms ?? TYPICAL_MS) <= localMs);

  while (spotify < spotifyMs) {
    // The pool furthest behind its share, among those with something left that fits.
    const open = [...pools.entries()].filter(([, list]) => list.some(fits));
    if (open.length === 0) break;
    const [pool, list] = open.sort(([a], [b]) => (used.get(a) ?? 0) / SHARES[a] - (used.get(b) ?? 0) / SHARES[b])[0]!;
    const c = list.find(fits)!;
    list.splice(list.indexOf(c), 1);
    const ms = c.ms ?? TYPICAL_MS;
    seen.add(c.id);
    byArtist.set(c.artist, (byArtist.get(c.artist) ?? 0) + 1);
    if (c.album) byAlbum.set(c.album, (byAlbum.get(c.album) ?? 0) + 1);
    if (c.spotify) spotify += ms;
    else local += ms;
    // Songs only on the site take nothing from a pool's Spotify share, but a
    // turn all the same, so one pool of files cannot take every turn.
    used.set(pool, (used.get(pool) ?? 0) + (c.spotify ? ms : ms / 2));
    out.push(c);
  }
  return spaced(out);

  /** No artist twice in a row: a song that repeats the one before swaps with the next that does not. */
  function spaced(list: Candidate[]): Candidate[] {
    for (let i = 1; i < list.length; i++) {
      if (list[i]!.artist !== list[i - 1]!.artist) continue;
      const j = list.findIndex((c, k) => k > i && c.artist !== list[i - 1]!.artist && (k + 1 >= list.length || list[k + 1]!.artist !== list[i]!.artist));
      if (j > i) [list[i], list[j]] = [list[j]!, list[i]!];
    }
    return list;
  }
}

// ——— Gathering the candidates ———

interface SongRow {
  id: string;
  title: string;
  length_ms: number | null;
  spotify_id: string | null;
  local: number;
  album_id: string | null;
  artists: string | null;
  skit: number;
}

interface SongFacts extends Omit<SongRow, 'artists'> {
  artists: string[];
}

/** A version of something rather than the thing (as on home's calendar). */
const VERSION = /\b(remix(es|ed)?|edit|version|live|acoustic|instrumental|sped[ -]?up|slowed|reverb|demo|rework|bootleg|skit|interlude)\b/i;

/** What a song needs for the list (its prediction: prediction.ts), for many songs at once. */
async function songFacts(ids: string[]): Promise<Map<string, SongFacts>> {
  const out = new Map<string, SongFacts>();
  for (let i = 0; i < ids.length; i += 400) {
    const { results } = await env.DB.prepare(
      `SELECT r.id, r.title, r.length_ms, r.spotify_id,
              EXISTS (SELECT 1 FROM file f WHERE f.recording_id = r.id AND f.audio_key IS NOT NULL) AS local,
              (SELECT ra.release_group_id FROM v_recording_album ra WHERE ra.recording_id = r.id LIMIT 1) AS album_id,
              (SELECT json_group_array(c.artist_id) FROM artist_credit c
               WHERE c.entity_type = 'recording' AND c.entity_id = r.id AND c.role = 'primary') AS artists,
              EXISTS (SELECT 1 FROM recording_kind k WHERE k.recording_id = r.id AND k.kind = 'skit') AS skit
       FROM json_each(?1) j JOIN recording r ON r.id = j.value`,
    )
      .bind(JSON.stringify(ids.slice(i, i + 400)))
      .all<SongRow>();
    for (const r of results) out.set(r.id, { ...r, artists: JSON.parse(r.artists ?? '[]') as string[] });
  }
  return out;
}

/** Recordings on the standard editions of some albums, with the album each is on. */
async function albumSongs(sql: string, ...binds: unknown[]): Promise<{ id: string; album: string; title: string; date: string | null; extra: string | null }[]> {
  return (await env.DB.prepare(sql).bind(...binds).all<{ id: string; album: string; title: string; date: string | null; extra: string | null }>()).results;
}

const years = (date: string, today: string) => Number(today.slice(0, 4)) - Number(date.slice(0, 4));
const ordinalYears = (n: number) => (n === 1 ? 'a year' : `${n} years`);
const shortDate = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

export interface TodayPlaylist {
  date: string;
  builtAt: string;
  songs: TodaySong[];
  /** How far off predictions are on his own ratings, in points (and guessing his average). */
  accuracy: { error: number; baseline: number; n: number } | null;
  spotify: { playlistId: string | null; pushedAt: string | null; pushed: number; error: string | null };
  /** The day's picture (today-cover.ts), absent before 15 Dec 2026. */
  cover?: TodayCover | null;
}

const KEY = 'today_playlist';

export async function storedToday(): Promise<TodayPlaylist | null> {
  const row = await env.DB.prepare('SELECT value FROM app_setting WHERE key = ?').bind(KEY).first<{ value: string }>();
  try {
    return row ? (JSON.parse(row.value) as TodayPlaylist) : null;
  } catch {
    return null;
  }
}

async function store(today: TodayPlaylist): Promise<void> {
  await env.DB.prepare('INSERT INTO app_setting (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    .bind(KEY, JSON.stringify(today))
    .run();
}

/** Today's playlist: the one kept if it is today's, else made now. */
export async function todayPlaylist(userId: string, now = new Date()): Promise<TodayPlaylist> {
  const kept = await storedToday();
  if (kept && kept.date === todayIn(now)) {
    // Made before covers were: fetched once, then kept like the rest.
    if (kept.cover === undefined) {
      kept.cover = await todayCover(kept.date, null);
      await store(kept);
    }
    return kept;
  }
  return buildToday(userId, now, kept);
}

/** Makes the day's playlist and keeps it (not yet on Spotify: pushToday). */
export async function buildToday(userId: string, now = new Date(), kept: TodayPlaylist | null = null): Promise<TodayPlaylist> {
  const today = todayIn(now);
  const mmdd = today.slice(5);
  const facts = await trackFacts(userId);
  const prediction = await predictionModel(userId, facts);
  const scoreOf = new Map(facts.map((f) => [f.id, f.score]));
  const since = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();

  const [recentRows, played, away, anniversaries, birthdays, fresh] = await Promise.all([
    env.DB.prepare(`SELECT DISTINCT recording_id AS id FROM play WHERE user_id = ?1 AND played_at >= ?2 AND recording_id IS NOT NULL`)
      .bind(userId, since(14))
      .all<{ id: string; }>(),
    playedUnrated(userId),
    apart(),
    // Albums, EPs and singles out on this date in another year: their standard editions' songs.
    albumSongs(
      `SELECT t.recording_id AS id, g.id AS album, g.title, g.first_release_date AS date, g.type AS extra
       FROM release_group g
       JOIN v_release_group_canonical gc ON gc.release_group_id = g.id
       JOIN track t ON t.release_id = gc.release_id
       WHERE g.date_precision = 'day' AND g.status = 'released' AND substr(g.first_release_date, 6, 5) = ?1
         AND g.first_release_date < ?2 AND (coalesce(g.official, 1) = 1 OR g.keep_unofficial = 1)`,
      mmdd,
      today,
    ),
    // Artists born or formed on this date: their songs he has rated, or that are on their albums.
    albumSongs(
      `SELECT c2.entity_id AS id, a.id AS album, coalesce(a.name, '') AS title, a.begin_date AS date, a.kind AS extra
       -- The few artists born on the day first, then their credits by index
       -- (joined the other way round it read every credit: 200,000 rows).
       FROM (SELECT id, name, begin_date, kind FROM artist
             WHERE begin_precision = 'day' AND end_date IS NULL AND substr(begin_date, 6, 5) = ?1) a
       CROSS JOIN artist_credit c2
       WHERE c2.artist_id = a.id AND c2.role = 'primary' AND c2.entity_type = 'recording'
       LIMIT 600`,
      mmdd,
    ),
    // New: out in the last six weeks, or added in the last fortnight.
    albumSongs(
      `SELECT t.recording_id AS id, g.id AS album, g.title, g.first_release_date AS date,
              CASE WHEN g.first_release_date >= ?1 THEN 'out' ELSE 'added' END AS extra
       FROM release_group g
       JOIN v_release_group_canonical gc ON gc.release_group_id = g.id
       JOIN track t ON t.release_id = gc.release_id
       WHERE g.status = 'released' AND (coalesce(g.official, 1) = 1 OR g.keep_unofficial = 1)
         AND (g.first_release_date >= ?1 OR g.created_at >= ?2)
       LIMIT 800`,
      since(42).slice(0, 10),
      since(14),
    ),
  ]);
  const recent = new Set(recentRows.results.map((r) => r.id));

  // The unrated songs by the artists he rates best, for the predicted pool.
  const artistLeans = prediction.model.leans[0]!;
  const leaning = [...artistLeans.entries()]
    .filter(([id, l]) => (prediction.model.counts.get(id) ?? 0) >= 3 && l >= 3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([id]) => id);
  const gems = leaning.length
    ? await albumSongs(
        // Twelve unrated songs an artist, a different twelve each day (ordered
        // by the ids from a point the day picks): each is read in full to be
        // predicted, and 40 artists' whole catalogues came to 6,700 songs.
        `SELECT id, album, '' AS title, NULL AS date, NULL AS extra FROM (
           SELECT c.entity_id AS id, c.artist_id AS album,
                  row_number() OVER (PARTITION BY c.artist_id ORDER BY substr(c.entity_id, ?2) || c.entity_id) AS n
           FROM artist_credit c
           WHERE c.artist_id IN (SELECT value FROM json_each(?1)) AND c.entity_type = 'recording' AND c.role = 'primary'
             AND NOT EXISTS (SELECT 1 FROM rating y WHERE y.entity_type = 'recording' AND y.entity_id = c.entity_id))
         WHERE n <= 12`,
        JSON.stringify(leaning),
        (Number(today.slice(8, 10)) % 30) + 1,
      )
    : [];

  // Liked: rated 80 or more, not played in a fortnight.
  const liked = facts.filter((f) => f.score >= 80 && !recent.has(f.id));

  const wanted = new Set<string>([
    ...liked.map((f) => f.id),
    ...played.map(([id]) => id),
    ...anniversaries.map((s) => s.id),
    ...birthdays.map((s) => s.id),
    ...fresh.map((s) => s.id),
    ...gems.filter((g) => !scoreOf.has(g.id)).map((g) => g.id),
  ]);
  const [songs, predictedOf] = await Promise.all([songFacts([...wanted]), predictedScores(userId, [...wanted], prediction)]);

  const candidates: Candidate[] = [];
  const offer = (
    id: string,
    pool: Pool,
    why: (score: number | null, predicted: number | null) => string | null,
    { min = 70, rankBoost = 0, scale = 1 } = {},
  ): Candidate | null => {
    const s = songs.get(id);
    if (!s || s.skit || away.recordings.has(id)) return null;
    const exact = scoreOf.get(id);
    const score = exact == null ? null : Math.round(exact);
    if (score !== null && score < 65) return null;
    if (score === null && VERSION.test(s.title)) return null;
    const predicted = score === null ? (predictedOf.get(id) ?? null) : null;
    if (score === null && predicted === null) return null;
    const likely = score ?? predicted!;
    if (likely < min) return null;
    const said = why(score, predicted);
    if (!said) return null;
    // Every song not rated says what it is predicted, wherever it came from.
    const text = predicted !== null && !said.includes('predicted') ? `${said} · predicted ${predicted}` : said;
    const c: Candidate = {
      id,
      artist: s.artists[0] ?? id,
      album: s.album_id,
      ms: s.length_ms,
      spotify: Boolean(s.spotify_id),
      local: Boolean(s.local),
      pool,
      why: text,
      rank: likely * scale + rankBoost,
      predicted,
    };
    candidates.push(c);
    return c;
  };

  // Any favourite, not only the very best: scaled down, so the day's shake
  // decides more than a point or two of score.
  for (const f of liked) offer(f.id, 'liked', (score) => `You gave it ${score}`, { min: 80, scale: 0.1 });
  for (const [id, n] of played) {
    if (recent.has(id) && n < 20) continue;
    offer(id, 'played', () => `Played ${n} times, not rated yet`, { min: 0, rankBoost: Math.log1p(n) * 4 });
  }
  for (const s of anniversaries) {
    const y = years(s.date!, today);
    const big = y === 1 || y % 5 === 0;
    offer(s.id, 'anniversary', () => `${s.title} came out ${ordinalYears(y)} ago today`, { min: big ? 68 : 72, rankBoost: big ? 6 : 0 });
  }
  // Two songs a birthday at most, the best liked first.
  const perBirthday = new Map<string, number>();
  for (const s of [...birthdays].sort((a, b) => (scoreOf.get(b.id) ?? 0) - (scoreOf.get(a.id) ?? 0))) {
    if ((perBirthday.get(s.album) ?? 0) >= 2) continue;
    const y = years(s.date!, today);
    const person = s.extra === 'person' || s.extra === 'character';
    const c = offer(s.id, 'anniversary', () => (person ? `${s.title}’s birthday: ${y} today` : `${s.title} formed ${ordinalYears(y)} ago today`), { min: 75 });
    if (c) perBirthday.set(s.album, (perBirthday.get(s.album) ?? 0) + 1);
  }
  for (const s of fresh) {
    offer(s.id, 'new', () => (s.extra === 'out' && s.date ? `New: ${s.title}, out ${shortDate(s.date)}` : `Just added: ${s.title}`), { min: 65 });
  }
  for (const g of gems) {
    if (scoreOf.has(g.id) || recent.has(g.id)) continue;
    offer(g.id, 'predicted', (_s, predicted) => `Not rated yet; predicted ${predicted}`, { min: 74 });
  }

  const chosen = assemble(candidates, { seed: today });
  const cover = await todayCover(today, kept?.cover);
  const result: TodayPlaylist = {
    cover,
    date: today,
    builtAt: now.toISOString(),
    songs: chosen.map((c) => ({ id: c.id, pool: c.pool, why: c.why, predicted: c.predicted, localOnly: !c.spotify })),
    accuracy: modelAccuracy(prediction),
    spotify: { playlistId: kept?.spotify.playlistId ?? null, pushedAt: null, pushed: 0, error: null },
  };
  await store(result);
  return result;
}

/** The Spotify playlist's name: the day and date, "Thursday 17th December". */
export function playlistName(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  const day = d.getUTCDate();
  const suffix = day % 10 === 1 && day !== 11 ? 'st' : day % 10 === 2 && day !== 12 ? 'nd' : day % 10 === 3 && day !== 13 ? 'rd' : 'th';
  const part = (options: Intl.DateTimeFormatOptions) => d.toLocaleDateString('en-GB', { ...options, timeZone: 'UTC' });
  return `${part({ weekday: 'long' })} ${day}${suffix} ${part({ month: 'long' })}`;
}

/**
 * The day's list onto Spotify: the one playlist (named for the day) replaced in place
 * (made the first time), the songs only on the site left out.
 */
export async function pushToday(userId: string): Promise<TodayPlaylist> {
  const { spotifyFor } = await import('./spotify/client');
  const { resolveSpotifyIds } = await import('./spotify/match');
  const { ensurePlaylist, replaceItems } = await import('./spotify/push');
  const today = await todayPlaylist(userId);
  const ids = today.songs.filter((s) => !s.localOnly).map((s) => s.id);
  try {
    const spotify = spotifyFor(userId);
    const { matched } = await resolveSpotifyIds(spotify, ids);
    const uris = [...new Set(ids.flatMap((id) => (matched.has(id) ? [`spotify:track:${matched.get(id)}`] : [])))];
    const playlist = await ensurePlaylist(spotify, today.spotify.playlistId, {
      name: playlistName(today.date),
      description: `Made for you each morning: favourites, new music, anniversaries and songs you play but have not rated. ${today.date}, music.cillianloftus.com/today${
        today.cover ? `. Cover: ${today.cover.artist.slice(0, 60)}, Wikimedia Commons (${today.cover.license})` : ''
      }`,
    });
    await replaceItems(spotify, playlist.id, uris);
    await uploadTodayCover(spotify, playlist.id, today.cover ?? null);
    today.spotify = { playlistId: playlist.id, pushedAt: new Date().toISOString(), pushed: uris.length, error: null };
  } catch (error) {
    today.spotify = { ...today.spotify, error: error instanceof Error ? error.message : String(error) };
  }
  await store(today);
  return today;
}

/** For the night's tasks: the owner's playlist made and sent to Spotify. */
export async function morningToday(): Promise<{ songs: number; pushed: number; error: string | null }> {
  const { ownerId } = await import('./auth/user');
  const owner = await ownerId();
  if (!owner) return { songs: 0, pushed: 0, error: 'No owner' };
  await buildToday(owner, new Date(), await storedToday());
  const { connection } = await import('./spotify/client');
  const today = (await connection(owner)) ? await pushToday(owner) : (await storedToday())!;
  if (today.spotify.error) throw new Error(today.spotify.error);
  return { songs: today.songs.length, pushed: today.spotify.pushed, error: today.spotify.error };
}
