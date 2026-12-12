/**
 * The review queue in the order worth working through: items about music
 * Cillian has rated come first, then items by the artists he has rated
 * most, so a few thousand open pairs start with the ones he cares about.
 * It can be narrowed to one artist (the pills) or by a search over titles
 * and artists.
 *
 * Which artist and title each item is about is kept until new items are
 * raised (byStamp on the anomaly rowids: building it reads ~20,000 rows
 * for 3,000 items); how much each artist matters moves with the ratings
 * (byScores). A page then reads only the open items of one kind.
 */

import { env } from 'cloudflare:workers';
import { byScores, byStamp } from './library-cache';
import type { Anomaly, AnomalyKind } from './review';
import { normaliseName } from './text';

/** Per item: its title and its artists, [id, name]. */
type Index = Record<string, { t: string; a: [string, string][] }>;

async function reviewIndex(kind: AnomalyKind): Promise<Index> {
  const stamp = String((await env.DB.prepare(`SELECT max(rowid) AS n FROM anomaly`).first<number>('n')) ?? 0);
  return byStamp(`review-index:v1:${kind}`, stamp, async () => {
    const { results } = await env.DB.prepare(
      `SELECT a.id,
              CASE a.entity_type
                WHEN 'artist' THEN (SELECT name FROM artist WHERE id = a.entity_a)
                WHEN 'recording' THEN (SELECT title FROM recording WHERE id = a.entity_a)
                ELSE (SELECT title FROM release_group WHERE id = a.entity_a) END AS t,
              CASE a.entity_type
                WHEN 'artist' THEN (SELECT json_group_array(json_array(id, name)) FROM artist WHERE id = a.entity_a)
                ELSE (SELECT json_group_array(json_array(ar.id, coalesce(c.credited_as, ar.name))) FROM artist_credit c JOIN artist ar ON ar.id = c.artist_id
                      WHERE c.entity_type = a.entity_type AND c.entity_id = a.entity_a AND c.role = 'primary') END AS a
       FROM anomaly a WHERE a.status = 'open' AND a.kind = ?`,
    )
      .bind(kind)
      .all<{ id: string; t: string | null; a: string | null }>();
    const index: Index = {};
    for (const r of results) {
      let artists: [string, string][] = [];
      try {
        artists = (JSON.parse(r.a ?? '[]') as [string, string][]).filter((x) => x && x[0]);
      } catch {
        /* None known. */
      }
      index[r.id] = { t: r.t ?? '', a: artists };
    }
    return index;
  });
}

/** How much each artist matters (songs and albums rated), and what is rated. */
export async function care(userId: string | null): Promise<{ artists: Record<string, number>; rated: string[] }> {
  if (!userId) return { artists: {}, rated: [] };
  return byScores('review-care:v1', userId, async () => {
    const [byArtist, rated] = await env.DB.batch([
      env.DB.prepare(
        `SELECT c.artist_id AS id, count(DISTINCT r.entity_id) AS n
         FROM rating r JOIN artist_credit c ON c.entity_type = r.entity_type AND c.entity_id = r.entity_id AND c.role = 'primary'
         WHERE r.user_id = ? GROUP BY c.artist_id`,
      ).bind(userId),
      env.DB.prepare(`SELECT DISTINCT entity_id AS id FROM rating WHERE user_id = ?`).bind(userId),
    ]);
    return {
      artists: Object.fromEntries((byArtist!.results as { id: string; n: number }[]).map((r) => [r.id, r.n])),
      rated: (rated!.results as { id: string }[]).map((r) => r.id),
    };
  });
}

export interface ReviewFilter {
  /** One artist's items only. */
  artist?: string | null;
  /** Words in the title or an artist's name. */
  q?: string | null;
}

export interface ArtistPill {
  id: string;
  name: string;
  /** Open items of this kind about them (within the search). */
  count: number;
}

export interface ReviewQueue<T = Anomaly> {
  items: T[];
  /** How many match the filter, all pages. */
  matched: number;
  pills: ArtistPill[];
  /** The artist filtered on, by name, when there is one. */
  artistName: string | null;
}

const PILLS = 14;

export async function reviewQueue(kind: AnomalyKind, userId: string | null, filter: ReviewFilter, limit: number): Promise<ReviewQueue> {
  const [index, cares, open] = await Promise.all([
    reviewIndex(kind),
    care(userId),
    env.DB.prepare(
      `SELECT id, kind, entity_type, entity_a, entity_b, detected_at, status, resolution, skipped_at
       FROM anomaly WHERE status = 'open' AND kind = ?`,
    )
      .bind(kind)
      .all<Anomaly>(),
  ]);
  return arrange(open.results, index, cares, filter, limit);
}

/** The sorting and narrowing, apart from the database: tested on its own. */
export function arrange(
  open: Anomaly[],
  index: Index,
  cares: { artists: Record<string, number>; rated: string[] },
  filter: ReviewFilter,
  limit: number,
): ReviewQueue {
  const rated = new Set(cares.rated);
  const result = narrow(open, (a) => index[a.id] ?? { t: '', a: [] }, cares, filter, {
    // Items about music rated first.
    bonus: (a) => (rated.has(a.entity_a) || (a.entity_b !== null && rated.has(a.entity_b)) ? 1_000_000 : 0),
    // Skipped ones last, longest-skipped first among them, as before.
    first: (x, y) => Number(Boolean(x.skipped_at)) - Number(Boolean(y.skipped_at)) || (x.skipped_at ?? '').localeCompare(y.skipped_at ?? ''),
    last: (x, y) => x.detected_at.localeCompare(y.detected_at) || x.id.localeCompare(y.id),
  });
  return { ...result, items: result.items.slice(0, limit) };
}

/**
 * Any review list narrowed and ordered the same way: by a search over each
 * item's title and artists, or to one artist (the pills, the artists most
 * worth working through first), the artists rated most first. The Not
 * official list uses it as the queue does.
 */
export function narrow<T>(
  items: T[],
  describe: (item: T) => { t: string; a: [string, string][] },
  cares: { artists: Record<string, number> },
  filter: ReviewFilter,
  order: { bonus?: (item: T) => number; first?: (x: T, y: T) => number; last?: (x: T, y: T) => number } = {},
): ReviewQueue<T> {
  const words = filter.q ? normaliseName(filter.q).split(/s+/).filter(Boolean) : [];
  const searched = items.filter((item) => {
    if (words.length === 0) return true;
    const { t, a: artists } = describe(item);
    const text = normaliseName([t, ...artists.map(([, name]) => name)].join(' '));
    return words.every((w) => text.includes(w));
  });

  // The pills: the artists most worth working through among what matches the search.
  const tally = new Map<string, ArtistPill & { care: number }>();
  for (const item of searched) {
    for (const [id, name] of describe(item).a) {
      const pill = tally.get(id) ?? { id, name, count: 0, care: cares.artists[id] ?? 0 };
      pill.count++;
      tally.set(id, pill);
    }
  }
  const ranked = [...tally.values()].sort((x, y) => y.care - x.care || y.count - x.count || x.name.localeCompare(y.name));
  let pills = ranked.slice(0, PILLS);
  const chosen = filter.artist ? tally.get(filter.artist) : undefined;
  if (chosen && !pills.includes(chosen)) pills = [chosen, ...pills.slice(0, PILLS - 1)];

  const matching = filter.artist ? searched.filter((item) => describe(item).a.some(([id]) => id === filter.artist)) : searched;
  const worth = (item: T) => (order.bonus?.(item) ?? 0) + Math.max(0, ...describe(item).a.map(([id]) => cares.artists[id] ?? 0));
  const scored = matching.map((item) => ({ item, worth: worth(item) }));
  scored.sort((x, y) => (order.first?.(x.item, y.item) ?? 0) || y.worth - x.worth || (order.last?.(x.item, y.item) ?? 0));
  return {
    items: scored.map((s) => s.item),
    matched: matching.length,
    pills: pills.map(({ id, name, count }) => ({ id, name, count })),
    artistName: chosen?.name ?? null,
  };
}
