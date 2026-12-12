/**
 * The front page's pulse: what has moved this week, worked out from what
 * the page already holds (the rated songs' facts, the recent ratings), so
 * it costs no reads of its own. Pure, and tested.
 */

import type { TrackFact } from './discover';
import type { RecentRating } from './overview';

const DAY = 86_400_000;
const ZONE = 'Europe/Dublin';
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);

/** The local day (YYYY-MM-DD) of an instant. */
export function localDay(at: number, zone = ZONE): string {
  return new Date(at).toLocaleDateString('en-CA', { timeZone: zone });
}

export interface RatingPulse {
  /** Songs rated in the last seven days. */
  week: number;
  /** The seven days before those. */
  weekBefore: number;
  /** Their average, and the average of everything rated before them. */
  average: number | null;
  usual: number | null;
  /** Songs rated on each of the last fourteen days, oldest first; the last is today. */
  days: { day: string; count: number }[];
  /** Days in a row, up to today (or yesterday, if nothing yet today), with a rating. */
  streak: number;
  /** The best song rated this week. */
  best: { id: string; title: string; score: number; by: string; albumId: string | null } | null;
}

export function ratingPulse(facts: TrackFact[], now = Date.now(), zone = ZONE): RatingPulse {
  const today = localDay(now, zone);
  const dayKeys: string[] = [];
  for (let i = 13; i >= 0; i--) dayKeys.push(localDay(now - i * DAY, zone));
  const counts = new Map(dayKeys.map((d) => [d, 0]));
  const weekStart = dayKeys[7]!;
  const before = dayKeys[0]!;

  const week: TrackFact[] = [];
  const earlier: number[] = [];
  let weekBefore = 0;
  const rated = new Set<string>();
  for (const f of facts) {
    if (!f.ratedAt) {
      earlier.push(f.score);
      continue;
    }
    const day = localDay(Date.parse(f.ratedAt), zone);
    rated.add(day);
    if (counts.has(day)) counts.set(day, counts.get(day)! + 1);
    if (day >= weekStart && day <= today) week.push(f);
    else {
      earlier.push(f.score);
      if (day >= before && day < weekStart) weekBefore++;
    }
  }

  let streak = 0;
  for (let i = rated.has(today) ? 0 : 1; rated.has(localDay(now - i * DAY, zone)); i++) streak++;

  const top = [...week].sort((a, b) => b.score - a.score || (b.ratedAt ?? '').localeCompare(a.ratedAt ?? ''))[0];
  return {
    week: week.length,
    weekBefore,
    average: week.length ? Math.round(mean(week.map((f) => f.score))) : null,
    usual: earlier.length >= 20 ? Math.round(mean(earlier)) : null,
    days: dayKeys.map((day) => ({ day, count: counts.get(day)! })),
    streak,
    best: top
      ? {
          id: top.id,
          title: top.title,
          score: Math.round(top.score),
          by: top.credits.filter((c) => c.role === 'primary').map((c) => c.name).join(', '),
          albumId: top.albumId,
        }
      : null,
  };
}

/** One sitting's ratings: songs from one album rated one after another, or an album itself. */
export interface RatingSession {
  key: string;
  albumId: string | null;
  title: string;
  artKey: string | null;
  credits: RecentRating['credits'];
  /** The latest rating's time. */
  at: string;
  /** The album's own rating, when it was rated as a whole in the sitting. */
  album: RecentRating | null;
  songs: RecentRating[];
}

/**
 * Recent ratings gathered into sittings: a run of songs from one album
 * (and the album, if rated with them) becomes one, newest first, so a
 * night spent on one record reads as that, not eight lines of it.
 */
export function ratingSessions(ratings: RecentRating[], max = 4): RatingSession[] {
  const out: RatingSession[] = [];
  for (const r of ratings) {
    const albumId = r.entity_type === 'release_group' ? r.entity_id : r.album_id;
    const last = out.at(-1);
    if (last && albumId && last.albumId === albumId && !(r.entity_type === 'release_group' && last.album)) {
      if (r.entity_type === 'release_group') last.album = r;
      else last.songs.push(r);
      continue;
    }
    if (out.length === max) break;
    const isAlbum = r.entity_type === 'release_group';
    out.push({
      key: `${r.entity_type}:${r.entity_id}`,
      albumId,
      title: isAlbum ? r.title : r.album_title ?? r.title,
      artKey: r.art_key,
      credits: r.credits,
      at: r.rated_at,
      album: isAlbum ? r : null,
      songs: isAlbum ? [] : [r],
    });
  }
  return out;
}
