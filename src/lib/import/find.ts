/**
 * Search to import: what you type (an album, an artist, a song) looked up
 * on Spotify, each result marked when it is already in the library, so the
 * import page can import with one tap instead of a link found elsewhere.
 *
 * "Already here" is by Spotify id first (an album's, an edition's, an
 * artist's), then by title and artist, since most albums came from
 * MusicBrainz and carry no Spotify id. Every lookup is by an index
 * (spotify_id is unique; release_group.title and artist.name are indexed).
 */

import { env } from 'cloudflare:workers';
import { connection, MARKET, spotifyFor } from '../spotify/client';
import { normaliseName, normaliseTitle } from '../text';

interface SpotifyImage {
  url: string;
  width: number | null;
}

interface SpotifyAlbum {
  id: string;
  name: string;
  album_type: 'album' | 'single' | 'compilation';
  total_tracks: number;
  release_date: string;
  images: SpotifyImage[];
  artists: { id: string; name: string }[];
}

interface SpotifyArtist {
  id: string;
  name: string;
  images: SpotifyImage[];
  followers?: { total: number };
}

interface SpotifyTrack {
  id: string;
  name: string;
  album: SpotifyAlbum;
}

export interface FoundAlbum {
  spotifyId: string;
  title: string;
  artists: string;
  /** "Album", "EP", "Single", "Compilation". */
  kind: string;
  year: string | null;
  tracks: number;
  image: string | null;
  /** The song searched for, when the album came from a song. */
  song: string | null;
  /** The album's page here, when it is already in the library. */
  here: string | null;
}

export interface FoundArtist {
  spotifyId: string;
  name: string;
  image: string | null;
  followers: number;
  here: string | null;
}

export type FindResult =
  | { ok: true; albums: FoundAlbum[]; artists: FoundArtist[] }
  | { ok: false; reason: 'spotify' | 'unreachable' };

/** The smallest image at least `px` wide, else the largest. */
function imageAt(images: SpotifyImage[], px: number): string | null {
  const sorted = [...images].sort((a, b) => (a.width ?? 0) - (b.width ?? 0));
  return (sorted.find((i) => (i.width ?? 0) >= px) ?? sorted.at(-1))?.url ?? null;
}

/** Spotify calls an EP a single; it tells them apart only by length, as its apps do. */
function kindOf(album: SpotifyAlbum): string {
  if (album.album_type === 'compilation') return 'Compilation';
  if (album.album_type === 'album') return 'Album';
  return album.total_tracks >= 4 ? 'EP' : 'Single';
}

/** A title without its trailing "(Deluxe Edition)" or " - Remastered", as the library keeps it. */
function plainTitle(title: string): string {
  return title.replace(/\s*[([][^)\]]*[)\]]\s*$/u, '').replace(/\s+-\s+[^-]+$/u, '').trim() || title;
}

/** Which albums are here: by Spotify id, then by title and primary artist. */
async function albumsHere(albums: SpotifyAlbum[]): Promise<Map<string, string>> {
  const here = new Map<string, string>();
  if (albums.length === 0) return here;
  const ids = JSON.stringify(albums.map((a) => a.id));
  const titles = JSON.stringify([...new Set(albums.flatMap((a) => [a.name, plainTitle(a.name)]))]);
  const [byId, byTitle] = await env.DB.batch<{ spotify_id: string | null; id: string; title: string; artist: string | null }>([
    env.DB.prepare(
      `SELECT spotify_id, id, title, NULL AS artist FROM release_group WHERE spotify_id IN (SELECT value FROM json_each(?1))
       UNION ALL
       SELECT spotify_id, release_group_id, title, NULL FROM release WHERE spotify_id IN (SELECT value FROM json_each(?1))`,
    ).bind(ids),
    env.DB.prepare(
      `SELECT NULL AS spotify_id, g.id, g.title, coalesce(c.credited_as, a.name) AS artist
       FROM release_group g
       JOIN artist_credit c ON c.entity_type = 'release_group' AND c.entity_id = g.id AND c.role = 'primary'
       JOIN artist a ON a.id = c.artist_id
       WHERE g.title COLLATE NOCASE IN (SELECT value FROM json_each(?1))`,
    ).bind(titles),
  ]);
  for (const row of byId!.results) if (row.spotify_id) here.set(row.spotify_id, row.id);
  for (const album of albums) {
    if (here.has(album.id)) continue;
    const title = normaliseTitle(plainTitle(album.name));
    const names = new Set(album.artists.map((a) => normaliseName(a.name)));
    const match = byTitle!.results.find((r) => normaliseTitle(r.title) === title && r.artist && names.has(normaliseName(r.artist)));
    if (match) here.set(album.id, match.id);
  }
  return here;
}

/** Which artists are here: by Spotify id, then by name when only one artist has it. */
async function artistsHere(artists: SpotifyArtist[]): Promise<Map<string, string>> {
  const here = new Map<string, string>();
  if (artists.length === 0) return here;
  const { results } = await env.DB.prepare(
    `SELECT spotify_id, id, name FROM artist WHERE spotify_id IN (SELECT value FROM json_each(?1))
     UNION ALL
     SELECT NULL, id, name FROM artist WHERE name COLLATE NOCASE IN (SELECT value FROM json_each(?2))`,
  )
    .bind(JSON.stringify(artists.map((a) => a.id)), JSON.stringify(artists.map((a) => a.name)))
    .all<{ spotify_id: string | null; id: string; name: string }>();
  for (const row of results) if (row.spotify_id) here.set(row.spotify_id, row.id);
  for (const artist of artists) {
    if (here.has(artist.id)) continue;
    const named = results.filter((r) => r.spotify_id === null && normaliseName(r.name) === normaliseName(artist.name));
    // Two artists here share the name: which one this is can't be told, so neither is claimed.
    if (new Set(named.map((r) => r.id)).size === 1) here.set(artist.id, named[0]!.id);
  }
  return here;
}

/**
 * Albums, artists and songs matching `query` on Spotify. A song's album
 * joins the albums (marked with the song), after the albums matched by
 * name. Needs the owner's Spotify connection.
 */
export async function findToImport(userId: string, query: string): Promise<FindResult> {
  const q = query.trim();
  if (!q) return { ok: true, albums: [], artists: [] };
  if (!(await connection(userId))) return { ok: false, reason: 'spotify' };
  let found: { albums?: { items: (SpotifyAlbum | null)[] }; artists?: { items: (SpotifyArtist | null)[] }; tracks?: { items: (SpotifyTrack | null)[] } };
  try {
    const params = new URLSearchParams({ q, type: 'album,artist,track', limit: '8', market: MARKET });
    found = await spotifyFor(userId, { patient: false }).get(`/search?${params}`);
  } catch (error) {
    console.warn('Import search failed', error);
    return { ok: false, reason: 'unreachable' };
  }

  const albums = (found.albums?.items ?? []).filter((a): a is SpotifyAlbum => Boolean(a));
  const songs = (found.tracks?.items ?? []).filter((t): t is SpotifyTrack => Boolean(t));
  const songOf = new Map<string, string>();
  for (const track of songs.slice(0, 5)) {
    if (!songOf.has(track.album.id)) songOf.set(track.album.id, track.name);
    if (!albums.some((a) => a.id === track.album.id)) albums.push(track.album);
  }
  // The best match, then only artists with a following: the search's tail
  // is mostly namesakes nobody listens to. (Where Spotify leaves out
  // followers, nobody is dropped for it.)
  const artists = (found.artists?.items ?? [])
    .filter((a): a is SpotifyArtist => Boolean(a))
    .filter((a, i) => i === 0 || a.followers === undefined || a.followers.total >= 1000)
    .slice(0, 6);

  const [albumHere, artistHere] = await Promise.all([albumsHere(albums), artistsHere(artists)]);
  return {
    ok: true,
    albums: albums.map((a) => ({
      spotifyId: a.id,
      title: a.name,
      artists: a.artists.map((x) => x.name).join(', '),
      kind: kindOf(a),
      year: a.release_date?.slice(0, 4) || null,
      tracks: a.total_tracks,
      image: imageAt(a.images, 200),
      song: songOf.get(a.id) ?? null,
      here: albumHere.has(a.id) ? `/album/${albumHere.get(a.id)}` : null,
    })),
    artists: artists.map((a) => ({
      spotifyId: a.id,
      name: a.name,
      image: imageAt(a.images, 200),
      followers: a.followers?.total ?? 0,
      here: artistHere.has(a.id) ? `/artist/${artistHere.get(a.id)}` : null,
    })),
  };
}
