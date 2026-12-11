/**
 * An album's Type and Mood (migrations 0088, 0089), set by hand: what kind
 * of record it is ("concept album", "storytelling") and how it feels
 * ("melancholic", "nocturnal"). One table of names, each in one of the two
 * lists (facet). Read and set as genres are (a list typed or pasted,
 * genre-list.ts's parsing), shown beside an album's genres, each name with
 * a page of the albums carrying it.
 */

import { env } from 'cloudflare:workers';
import { parseGenreList } from './genre-list';

export const FACETS = ['type', 'mood'] as const;
export type Facet = (typeof FACETS)[number];
export const FACET_LABELS: Record<Facet, string> = { type: 'Type', mood: 'Mood' };
export const isFacet = (value: unknown): value is Facet => FACETS.includes(value as Facet);

export interface Descriptor {
  id: string;
  name: string;
  facet: Facet;
}

/** An album's names in one list (or both), in the order they were given. */
export async function albumDescriptors(albumId: string, facet?: Facet): Promise<Descriptor[]> {
  const { results } = await env.DB.prepare(
    `SELECT d.id, d.name, d.facet FROM album_descriptor a JOIN descriptor d ON d.id = a.descriptor_id
     WHERE a.release_group_id = ?1 AND (?2 IS NULL OR d.facet = ?2) ORDER BY a.rowid`,
  )
    .bind(albumId, facet ?? null)
    .all<Descriptor>();
  return results;
}

/** Every name in a list, most used first, for suggestions. */
export async function descriptorNames(facet: Facet): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT d.name FROM descriptor d LEFT JOIN album_descriptor a ON a.descriptor_id = d.id
     WHERE d.facet = ? GROUP BY d.id ORDER BY count(a.release_group_id) DESC, d.name`,
  )
    .bind(facet)
    .all<{ name: string }>();
  return results.map((r) => r.name);
}

/**
 * Sets an album's names in one list to exactly these (a list as typed or
 * pasted), adding any name not known yet to that list. A name already in
 * the other list stays there. Answers whether anything changed.
 */
export async function setAlbumDescriptors(albumId: string, facet: Facet, text: string): Promise<boolean> {
  const names = parseGenreList(text, await descriptorNames(facet));
  const now = (await albumDescriptors(albumId, facet)).map((d) => d.name);
  if (names.join('\u0000') === now.join('\u0000')) return false;
  const rows = JSON.stringify(names.map((name, i) => ({ name, id: crypto.randomUUID(), i })));
  // Taken off by hand: remembered, so no source (descriptor-sources.ts) adds it back.
  const gone = now.filter((n) => !names.includes(n));
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO album_descriptor_removed (release_group_id, descriptor_id)
       SELECT ?2, d.id FROM json_each(?1) j JOIN descriptor d ON d.name = j.value`,
    ).bind(JSON.stringify(gone), albumId),
    // Put back by hand: no longer held off.
    env.DB.prepare(
      `DELETE FROM album_descriptor_removed WHERE release_group_id = ?2 AND descriptor_id IN (SELECT d.id FROM json_each(?1) j JOIN descriptor d ON d.name = j.value ->> '$.name')`,
    ).bind(rows, albumId),
    env.DB.prepare(
      `INSERT INTO descriptor (id, name, facet) SELECT j.value ->> '$.id', j.value ->> '$.name', ?2 FROM json_each(?1) j WHERE true ON CONFLICT (name) DO NOTHING`,
    ).bind(rows, facet),
    env.DB.prepare(
      `DELETE FROM album_descriptor WHERE release_group_id = ?1 AND descriptor_id IN (SELECT id FROM descriptor WHERE facet = ?2)`,
    ).bind(albumId, facet),
    env.DB.prepare(
      `INSERT OR IGNORE INTO album_descriptor (release_group_id, descriptor_id)
       SELECT ?2, d.id FROM json_each(?1) j JOIN descriptor d ON d.name = j.value ->> '$.name' ORDER BY j.value ->> '$.i'`,
    ).bind(rows, albumId),
  ]);
  return true;
}

/** One name and the albums carrying it. */
export async function descriptorDetail(id: string): Promise<{ descriptor: Descriptor; albumIds: string[] } | null> {
  const descriptor = await env.DB.prepare(`SELECT id, name, facet FROM descriptor WHERE id = ?`).bind(id).first<Descriptor>();
  if (!descriptor) return null;
  const { results } = await env.DB.prepare(`SELECT release_group_id AS id FROM album_descriptor WHERE descriptor_id = ?`).bind(id).all<{ id: string }>();
  return { descriptor, albumIds: results.map((r) => r.id) };
}
