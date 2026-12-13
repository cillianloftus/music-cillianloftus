/**
 * What has been happening lately, for Insights: the ratings of the last few
 * weeks against the usual, and the week's listening. Unlike the patterns in
 * discover.ts, which move only as the whole library does, these turn over
 * with every week, so the page has something new each time it is opened.
 * Written as findings, so they share their cards.
 */

import type { Finding, TrackFact } from './discover';
import type { RecapView } from './recap/load';

const DAY = 86_400_000;
const round = Math.round;
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-GB')} ${n === 1 ? one : many}`;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
const primaryOf = (f: TrackFact) => f.credits.filter((c) => c.role === 'primary');
const byOf = (f: TrackFact) => primaryOf(f).map((c) => c.name).join(', ');

/**
 * The window: the last month, or the last week while the month holds most
 * of the library (as in its first weeks, when every rating was "this month"
 * and there was no usual to set it against).
 */
function windowOf(facts: TrackFact[], now: number): { days: number; label: string } {
  const month = facts.filter((f) => f.ratedAt && Date.parse(f.ratedAt) >= now - 30 * DAY).length;
  return month > facts.length / 2 ? { days: 7, label: 'week' } : { days: 30, label: 'month' };
}

/** The last month's (or week's) ratings against everything before: how many, how generous, who, and the best of them. */
export function ratedLately(facts: TrackFact[], now = Date.now()): Finding[] {
  const { days, label } = windowOf(facts, now);
  const since = now - days * DAY;
  const recent = facts.filter((f) => f.ratedAt && Date.parse(f.ratedAt) >= since);
  const before = facts.filter((f) => !f.ratedAt || Date.parse(f.ratedAt) < since);
  if (recent.length === 0) return [];
  const out: Finding[] = [];
  const avg = mean(recent.map((f) => f.score));
  const usual = before.length >= 20 ? mean(before.map((f) => f.score)) : null;
  const gap = usual === null ? 0 : round(avg - usual);
  out.push({
    key: 'lately:pace',
    kind: 'lately',
    headline:
      usual === null || Math.abs(gap) < 2
        ? `${plural(recent.length, 'song')} rated in the last ${label}, averaging ${round(avg)}`
        : `You’ve been ${gap > 0 ? 'generous' : 'hard to please'} this ${label}: ${plural(recent.length, 'song')} averaging ${round(avg)}`,
    detail: usual === null ? 'Too few earlier ratings to compare with.' : `Your usual is ${round(usual)}${Math.abs(gap) >= 2 ? `, so ${Math.abs(gap)} points ${gap > 0 ? 'higher' : 'lower'}` : ''}.`,
    strength: 3,
    tracks: recent.length,
    tone: Math.abs(gap) < 2 ? 'neutral' : gap > 0 ? 'up' : 'down',
    label: `This ${label}`,
    figure: round(avg),
    delta: usual === null ? undefined : gap,
    lead: `${plural(recent.length, 'song')} rated`,
  });

  const best = [...recent].sort((a, b) => b.score - a.score || (b.ratedAt ?? '').localeCompare(a.ratedAt ?? ''))[0]!;
  const rank = facts.filter((f) => f.score > best.score).length + 1;
  out.push({
    key: `lately:best:${best.id}`,
    kind: 'lately',
    headline: `Best new rating: “${best.title}”${byOf(best) ? ` by ${byOf(best)}` : ''}, ${round(best.score)}`,
    detail: rank <= 1 ? 'Your highest-scored song of all.' : `${ordinal(rank)} of the ${plural(facts.length, 'song')} you’ve rated.`,
    strength: 3,
    tracks: 1,
    tone: 'up',
    href: `/track/${best.id}`,
    label: 'Best new rating',
    figure: round(best.score),
    lead: `“${best.title}”${byOf(best) ? ` by ${byOf(best)}` : ''}`,
  });

  // Whose music took up the month's rating: the artist with the most.
  const counts = new Map<string, { id: string; name: string; scores: number[] }>();
  for (const f of recent)
    for (const c of primaryOf(f)) {
      const a = counts.get(c.id) ?? { id: c.id, name: c.name, scores: [] };
      a.scores.push(f.score);
      counts.set(c.id, a);
    }
  const busiest = [...counts.values()].sort((a, b) => b.scores.length - a.scores.length || mean(b.scores) - mean(a.scores))[0];
  if (busiest && busiest.scores.length >= 3) {
    out.push({
      key: `lately:artist:${busiest.id}`,
      kind: 'lately',
      headline: `${busiest.name} has had most of your attention: ${plural(busiest.scores.length, 'song')} rated this ${label}`,
      detail: `${plural(busiest.scores.length, 'song')} rated this ${label}, averaging ${round(mean(busiest.scores))}.`,
      strength: 2,
      tracks: busiest.scores.length,
      tone: 'neutral',
      href: `/artist/${busiest.id}`,
      label: 'Most of your attention',
      lead: busiest.name,
    });
  }

  // The month's lowest, when it is well under the usual: the one that let you down.
  const worst = [...recent].sort((a, b) => a.score - b.score)[0]!;
  if (usual !== null && worst !== best && worst.score <= usual - 20) {
    out.push({
      key: `lately:worst:${worst.id}`,
      kind: 'lately',
      headline: `The ${label}’s letdown: “${worst.title}”${byOf(worst) ? ` by ${byOf(worst)}` : ''}, ${round(worst.score)}`,
      detail: `${round(usual - worst.score)} points under your usual.`,
      strength: 1,
      tracks: 1,
      tone: 'down',
      href: `/track/${worst.id}`,
      label: 'The letdown',
      figure: round(worst.score),
      delta: -round(usual - worst.score),
      lead: `“${worst.title}”${byOf(worst) ? ` by ${byOf(worst)}` : ''}`,
    });
  }
  return out;
}

/** The last seven days of listening, from the recap: how much, who, what was new. */
export function heardLately(view: RecapView | null): Finding[] {
  if (!view || view.recap.totals.plays === 0) return [];
  const { recap, previous } = view;
  const out: Finding[] = [];
  const hours = recap.totals.minutes / 60;
  const was = previous && previous.minutes > 0 ? previous.minutes / 60 : null;
  const change = was === null ? null : round(((hours - was) / was) * 100);
  out.push({
    key: 'lately:week',
    kind: 'lately',
    headline:
      hours >= 1
        ? `${hours >= 10 ? round(hours) : Math.round(hours * 10) / 10} hours of music this week, across ${plural(recap.totals.songs, 'song')}`
        : `${plural(recap.totals.plays, 'play')} this week, across ${plural(recap.totals.songs, 'song')}`,
    detail:
      change === null || Math.abs(change) < 10
        ? `${plural(recap.totals.activeDays, 'day')} with music of the last seven.`
        : `${Math.abs(change)}% ${change > 0 ? 'more' : 'less'} than the week before.`,
    strength: 2,
    tracks: recap.totals.songs,
    tone: 'neutral',
    href: '/recap/last-7-days',
    label: 'Listening',
  });

  const artist = recap.artists[0];
  if (artist) {
    const named = view.artists[artist.key];
    out.push({
      key: `lately:heard:${artist.key}`,
      kind: 'lately',
      headline: `${artist.isNew ? 'New to you and already your most played' : 'Your most played this week'}: ${named?.name ?? artist.key}`,
      detail: `${plural(artist.plays, 'play')} across ${plural(artist.songs, 'song')}${view.songs[artist.topSong] ? `, most of all “${view.songs[artist.topSong]!.title}”` : ''}.`,
      strength: 2,
      tracks: artist.songs,
      tone: 'neutral',
      href: named?.id ? `/artist/${named.id}` : undefined,
      label: artist.isNew ? 'New and most played' : 'Most played this week',
      lead: named?.name ?? artist.key,
    });
  }

  // A song on repeat: played most and not yet rated, worth a rating.
  const unrated = recap.ratings.unrated[0];
  if (unrated && unrated.plays >= 3 && unrated.recording) {
    const song = view.songs[unrated.key];
    out.push({
      key: `lately:unrated:${unrated.recording}`,
      kind: 'lately',
      headline: `On repeat and not rated yet: “${song?.title ?? unrated.key}”`,
      detail: `${plural(unrated.plays, 'play')} this week${song?.artist ? `, by ${song.artist}` : ''}, and not rated yet.`,
      strength: 2,
      tracks: 1,
      tone: 'neutral',
      href: `/track/${unrated.recording}`,
      label: 'On repeat',
      lead: `“${song?.title ?? unrated.key}”`,
    });
  }

  const discovered = recap.discoveries;
  if (discovered && discovered.artists >= 2) {
    out.push({
      key: 'lately:new',
      kind: 'lately',
      headline: `${plural(discovered.artists, 'artist')} new to you this week`,
      detail: `${round(discovered.songShare * 100)}% of what you played was a first listen.`,
      strength: 1,
      tracks: discovered.songs,
      tone: 'up',
      href: '/recap/last-7-days',
      label: 'New to you',
    });
  }
  return out;
}

const ordinal = (n: number) => {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th';
  return `${n.toLocaleString('en-GB')}${suffix}`;
};
