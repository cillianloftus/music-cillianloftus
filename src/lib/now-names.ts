import { env } from 'cloudflare:workers';
import { findRecording, type PlayingSong } from './recording-match';

/**
 * The library's names for a song Spotify is playing: its title, everyone
 * credited (artists, then guests, each once, under the names they carry)
 * and the album it is on. Shown in place of Spotify's casing and artist
 * lists (Cillian, 14 Dec). The song is found as Now playing finds it
 * (recording-match.ts: Spotify id, then ISRC, then title and artist), and
 * each answer is held in the Worker for a while: the player is polled every
 * few seconds, so a song is looked up about once.
 */
export interface LibraryNames {
  title: string;
  artists: string[];
  album: string | null;
}

const HELD_MS = 10 * 60_000;
const held = new Map<string, { at: number; names: LibraryNames | null }>();

export async function libraryNames(song: PlayingSong & { album: string }): Promise<LibraryNames | null> {
  const key = `${song.spotifyId}\u0000${song.album}`;
  const kept = held.get(key);
  if (kept && Date.now() - kept.at < HELD_MS) return kept.names;
  const id = await findRecording(song);
  const row = id
    ? await env.DB.prepare(
        `SELECT r.title,
           (SELECT json_group_array(name) FROM (
              SELECT coalesce(c.credited_as, a.name) AS name FROM artist_credit c JOIN artist a ON a.id = c.artist_id
              WHERE c.entity_type = 'recording' AND c.entity_id = r.id AND c.role IN ('primary', 'featured')
              GROUP BY c.artist_id
              ORDER BY min(c.role = 'featured'), min(c.position))) AS artists,
           (SELECT g.title FROM track t JOIN release x ON x.id = t.release_id JOIN release_group g ON g.id = x.release_group_id
            WHERE t.recording_id = r.id
            ORDER BY lower(g.title) = lower(?2) DESC, g.type = 'single', x.date IS NULL, x.date LIMIT 1) AS album
         FROM recording r WHERE r.id = ?1`,
      )
        .bind(id, song.album)
        .first<{ title: string; artists: string; album: string | null }>()
    : null;
  const names = row ? { title: row.title, artists: JSON.parse(row.artists) as string[], album: row.album } : null;
  if (held.size > 500) held.clear();
  held.set(key, { at: Date.now(), names });
  return names;
}
