/**
 * Names in the library, offered as suggestions in the builder (and, later,
 * given to the language model so a mangled name can snap back to a real one).
 */

import { env } from 'cloudflare:workers';
import { byDay } from '../library-cache';

export async function genreNames(): Promise<string[]> {
  const { results } = await env.DB.prepare('SELECT name FROM genre ORDER BY name').all<{ name: string }>();
  return results.map((r) => r.name);
}

/**
 * The artists that matter most, by how many credits they have, in name
 * order. Alphabetically the first 2,000 of 32,900 stopped at about B (11
 * Dec), so Logic and Raul Cubina were never offered. Kept for the day.
 */
export function artistNames(limit = 2000): Promise<string[]> {
  return byDay(`artist-names:v2:${limit}`, async () => {
    const { results } = await env.DB.prepare(
      `SELECT DISTINCT a.name FROM (
         SELECT artist_id FROM artist_credit GROUP BY artist_id ORDER BY count(*) DESC LIMIT ?
       ) top JOIN artist a ON a.id = top.artist_id
       ORDER BY a.sort_name`,
    )
      .bind(limit)
      .all<{ name: string }>();
    return results.map((r) => r.name);
  });
}

/** Of these names, the ones some artist in the library has exactly (any case), as the library spells them. */
export async function knownArtistNames(names: string[]): Promise<string[]> {
  if (names.length === 0) return [];
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT a.name FROM json_each(?1) j JOIN artist a ON a.name = j.value COLLATE NOCASE`,
  )
    .bind(JSON.stringify(names.slice(0, 50)))
    .all<{ name: string }>();
  return results.map((r) => r.name);
}
