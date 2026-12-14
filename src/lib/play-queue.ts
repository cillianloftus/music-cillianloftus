/**
 * What a Play button asks for (?album, ?track, ?playlist, ?today), as the songs to
 * play and where to start: for /play and for the player that keeps going
 * between pages (src/lib/client/local-player.ts).
 *
 * Each song plays from your own file when you have uploaded it; with
 * Spotify connected, the rest come from Spotify (17 Nov: one queue for
 * both, so an album half uploaded plays whole, and a playlist mixes them).
 * A song with both plays as the setting says (playPrefer): on Spotify by
 * default, so it counts in Spotify's own history (Wrapped), the file
 * taking over whenever Spotify cannot play (the player decides, song by song).
 */
import { env } from 'cloudflare:workers';
import { albumQueue, editionQueue, songQueue, songsQueue, type PlayableTrack, type QueueSources } from './audio';
import { getDefinition } from './definitions';
import { selectIds } from './query/run';
import { connection } from './spotify/client';

/** Spotify may fill a queue's gaps when the listener has it connected. */
export async function queueSources(userId: string): Promise<QueueSources> {
  return { spotify: Boolean(await connection(userId)) };
}

/** A song both uploaded and on Spotify: which plays it. */
export type PlayPrefer = 'spotify' | 'file';
const PREFER_KEY = 'play_prefer';

export async function playPrefer(): Promise<PlayPrefer> {
  const row = await env.DB.prepare('SELECT value FROM app_setting WHERE key = ?').bind(PREFER_KEY).first<{ value: string }>();
  return row?.value === 'file' ? 'file' : 'spotify';
}

export async function setPlayPrefer(value: PlayPrefer): Promise<void> {
  await env.DB.prepare('INSERT INTO app_setting (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    .bind(PREFER_KEY, value)
    .run();
}

/**
 * An album as you listen to it: your edition (release_group.listen_release_id,
 * 0084) in its own order when you have chosen one, else the standard edition
 * and then any other editions' songs.
 */
async function yourAlbumQueue(albumId: string, sources: QueueSources): Promise<PlayableTrack[]> {
  const yours = await env.DB.prepare(`SELECT listen_release_id AS id FROM release_group WHERE id = ?`).bind(albumId).first<{ id: string | null }>();
  if (yours?.id) {
    const queue = await editionQueue(yours.id, sources);
    if (queue.length) return queue;
  }
  return albumQueue(albumId, sources);
}

export async function playQueue(params: URLSearchParams, sources: QueueSources = {}): Promise<{ queue: PlayableTrack[]; start: number }> {
  const albumId = params.get('album');
  const editionId = params.get('edition');
  const trackId = params.get('track');
  const playlistId = params.get('playlist');
  // One song as it stands now, for the player to freshen what it holds (12 Dec).
  const songId = params.get('song');
  let queue: PlayableTrack[] = [];
  if (songId) queue = await songQueue(songId, { spotify: true });
  else if (params.has('today')) {
    // Today's playlist (today-playlist.ts), as made this morning.
    const { storedToday } = await import('./today-playlist');
    queue = await songsQueue((await storedToday())?.songs.map((s) => s.id) ?? [], sources);
  } else if (playlistId) {
    // A playlist of tracks, in its order.
    const saved = await getDefinition(playlistId);
    if (saved && saved.definition.entity === 'recording') {
      queue = await songsQueue(await selectIds(saved.definition, { userId: saved.user_id, pins: saved.pins, excludes: saved.excludes }), sources);
    }
  } else if (editionId) {
    // One edition as it runs (28 Nov: Play on Side B played the standard album and then its new songs).
    queue = await editionQueue(editionId, sources);
  } else if (albumId) queue = await yourAlbumQueue(albumId, sources);
  else if (trackId) {
    // One song played from its album: the album, from that song on, so the music goes on
    // when it ends (17 Nov). The song alone if its album has nothing else to play.
    const home = await env.DB.prepare(`SELECT release_group_id AS id FROM v_recording_album WHERE recording_id = ? LIMIT 1`)
      .bind(trackId)
      .first<{ id: string }>();
    queue = home ? await yourAlbumQueue(home.id, sources) : [];
    // On your edition only, it may be on another of the album's: the whole album then.
    if (home && !queue.some((t) => t.recordingId === trackId)) queue = await albumQueue(home.id, sources);
    if (!queue.some((t) => t.recordingId === trackId)) queue = await songQueue(trackId, sources);
  }
  const start = Math.max(0, trackId ? queue.findIndex((t) => t.recordingId === trackId) : 0);
  return { queue, start };
}
