import { env } from 'cloudflare:workers';

/**
 * The library's names for a song Spotify is playing: its title, everyone
 * credited (artists, then guests, each once, under the names they carry)
 * and the album it is on. Shown in place of Spotify's casing and artist
 * lists (Cillian, 14 Dec). Found only by Spotify id or a listen already
 * matched (one indexed read): the player is polled every few seconds, so
 * no fuzzy matching here, and each answer is held in the Worker for a while.
 */
export interface LibraryNames {
  title: string;
  artists: string[];
  album: string | null;
}

const HELD_MS = 10 * 60_000;
const held = new Map<string, { at: number; names: LibraryNames | null }>();

export async function libraryNames(spotifyId: string, spotifyAlbum: string): Promise<LibraryNames | null> {
  const key = `${spotifyId}\u0000${spotifyAlbum}`;
  const kept = held.get(key);
  if (kept && Date.now() - kept.at < HELD_MS) return kept.names;
  const row = await env.DB.prepare(
    `WITH song AS (
       SELECT coalesce(
         (SELECT id FROM recording WHERE spotify_id = ?1),
         (SELECT recording_id FROM listen_track WHERE key = 'spotify:' || ?1)
       ) AS id
     )
     SELECT r.title,
       (SELECT json_group_array(name) FROM (
          SELECT coalesce(c.credited_as, a.name) AS name FROM artist_credit c JOIN artist a ON a.id = c.artist_id
          WHERE c.entity_type = 'recording' AND c.entity_id = r.id AND c.role IN ('primary', 'featured')
          GROUP BY c.artist_id
          ORDER BY min(c.role = 'featured'), min(c.position))) AS artists,
       (SELECT g.title FROM track t JOIN release x ON x.id = t.release_id JOIN release_group g ON g.id = x.release_group_id
        WHERE t.recording_id = r.id
        ORDER BY lower(g.title) = lower(?2) DESC, g.type = 'single', x.date IS NULL, x.date LIMIT 1) AS album
     FROM song JOIN recording r ON r.id = song.id`,
  )
    .bind(spotifyId, spotifyAlbum)
    .first<{ title: string; artists: string; album: string | null }>();
  let names: LibraryNames | null = null;
  if (row) {
    const artists = JSON.parse(row.artists) as string[];
    names = { title: row.title, artists, album: row.album };
  }
  if (held.size > 500) held.clear();
  held.set(key, { at: Date.now(), names });
  return names;
}
