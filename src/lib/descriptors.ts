/**
 * Descriptors (migration 0088): what an album is like, set by hand,
 * "concept album", "melancholic". Read and set as genres are (a list typed
 * or pasted, genre-list.ts's parsing), shown beside an album's genres, and
 * each with a page of the albums carrying it.
 */

import { env } from 'cloudflare:workers';
import { parseGenreList } from './genre-list';

export interface Descriptor {
  id: string;
  name: string;
}

/** An album's descriptors, in the order they were given. */
export async function albumDescriptors(albumId: string): Promise<Descriptor[]> {
  const { results } = await env.DB.prepare(
    `SELECT d.id, d.name FROM album_descriptor a JOIN descriptor d ON d.id = a.descriptor_id WHERE a.release_group_id = ? ORDER BY a.rowid`,
  )
    .bind(albumId)
    .all<Descriptor>();
  return results;
}

/** Every descriptor name, most used first, for suggestions. */
export async function descriptorNames(): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT d.name FROM descriptor d LEFT JOIN album_descriptor a ON a.descriptor_id = d.id GROUP BY d.id ORDER BY count(a.release_group_id) DESC, d.name`,
  ).all<{ name: string }>();
  return results.map((r) => r.name);
}

/**
 * Sets an album's descriptors to exactly these (a list as typed or pasted),
 * adding any name not known yet. Answers whether anything changed.
 */
export async function setAlbumDescriptors(albumId: string, text: string): Promise<boolean> {
  const names = parseGenreList(text, await descriptorNames());
  const now = (await albumDescriptors(albumId)).map((d) => d.name);
  if (names.join('\u0000') === now.join('\u0000')) return false;
  const rows = JSON.stringify(names.map((name, i) => ({ name, id: crypto.randomUUID(), i })));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO descriptor (id, name) SELECT j.value ->> '$.id', j.value ->> '$.name' FROM json_each(?1) j WHERE true ON CONFLICT (name) DO NOTHING`).bind(rows),
    env.DB.prepare(`DELETE FROM album_descriptor WHERE release_group_id = ?`).bind(albumId),
    env.DB.prepare(
      `INSERT INTO album_descriptor (release_group_id, descriptor_id)
       SELECT ?2, d.id FROM json_each(?1) j JOIN descriptor d ON d.name = j.value ->> '$.name' ORDER BY j.value ->> '$.i'`,
    ).bind(rows, albumId),
  ]);
  return true;
}

/** One descriptor and the albums carrying it. */
export async function descriptorDetail(id: string): Promise<{ descriptor: Descriptor; albumIds: string[] } | null> {
  const descriptor = await env.DB.prepare(`SELECT id, name FROM descriptor WHERE id = ?`).bind(id).first<Descriptor>();
  if (!descriptor) return null;
  const { results } = await env.DB.prepare(`SELECT release_group_id AS id FROM album_descriptor WHERE descriptor_id = ?`).bind(id).all<{ id: string }>();
  return { descriptor, albumIds: results.map((r) => r.id) };
}
