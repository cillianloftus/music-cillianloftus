/**
 * Now playing: Spotify Connect, read and steered through the Web API.
 * The music plays in Spotify's own app (the phone, a speaker, the
 * desktop); this site only reads what is on and sends it commands, so no
 * audio passes through here. Control needs Spotify Premium and the three
 * player scopes (granted on reconnecting at /manage/spotify).
 *
 *   GET  /me/player                 what is on, where, how far in
 *   GET  /me/player/devices         somewhere to play when nothing is active
 *   PUT  /me/player/play|pause      (play takes a context or track uris)
 *   POST /me/player/next|previous
 *   PUT  /me/player/seek|shuffle|repeat
 */

import { MARKET, SpotifyError, type SpotifyClient } from './client';
import type { NowState } from './now-state';

interface ApiImage {
  url: string;
  width: number | null;
}

interface ApiPlayback {
  is_playing: boolean;
  progress_ms: number | null;
  shuffle_state: boolean;
  repeat_state: 'off' | 'track' | 'context';
  currently_playing_type: 'track' | 'episode' | 'ad' | 'unknown';
  device: { id: string | null; name: string; type: string; volume_percent: number | null } | null;
  item: {
    id: string;
    name: string;
    duration_ms: number;
    artists: { id: string; name: string }[];
    album: { id: string; name: string; images: ApiImage[] };
  } | null;
}

export type { NowState };

/** Why a command could not be carried out, in words for the page. */
export class PlayerError extends Error {
  constructor(
    message: string,
    readonly reason: 'scope' | 'premium' | 'no-device' | 'other',
  ) {
    super(message);
    this.name = 'PlayerError';
  }
}

function explain(error: unknown): never {
  if (error instanceof SpotifyError) {
    if (error.status === 401 || (error.status === 403 && /scope/i.test(error.message))) {
      throw new PlayerError('Reconnect Spotify on Manage › Spotify to let this site control playback.', 'scope');
    }
    if (error.status === 403) throw new PlayerError('Spotify only lets Premium accounts be controlled from elsewhere.', 'premium');
    if (error.status === 404) throw new PlayerError('Open Spotify on your phone or computer first, so there is somewhere to play.', 'no-device');
  }
  throw error;
}

type ApiTrack = NonNullable<ApiPlayback['item']>;

function toTrack(item: ApiTrack): NonNullable<NowState['track']> {
  return {
    spotifyId: item.id,
    title: item.name,
    artists: item.artists.map((a) => a.name),
    artistIds: item.artists.map((a) => a.id),
    album: item.album.name,
    albumSpotifyId: item.album.id,
    art: [...item.album.images].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url ?? null,
    durationMs: item.duration_ms,
  };
}

export function toState(p: ApiPlayback | undefined, now = Date.now()): NowState | null {
  if (!p) return null;
  const item = p.currently_playing_type === 'track' ? p.item : null;
  return {
    playing: p.is_playing,
    progressMs: p.progress_ms ?? 0,
    at: now,
    shuffle: p.shuffle_state,
    repeat: p.repeat_state,
    device: p.device ? { name: p.device.name, type: p.device.type } : null,
    track: item ? toTrack(item) : null,
  };
}

/**
 * The song Spotify will play next, from its queue (which already follows
 * shuffle, repeat and autoplay), so the page can move on the moment the
 * current one ends instead of waiting for the next poll.
 */
export async function upNext(client: SpotifyClient): Promise<NowState['track']> {
  try {
    const { queue } = await client.get<{ queue: (ApiTrack & { type: string })[] }>('/me/player/queue');
    const next = queue.find((q) => q.type === 'track');
    return next ? toTrack(next) : null;
  } catch {
    // Only a guess; the poll still tells the truth.
    return null;
  }
}

/** What is on now, or null when nothing has played lately. */
export async function nowPlaying(client: SpotifyClient): Promise<NowState | null> {
  try {
    return toState(await client.get<ApiPlayback | undefined>(`/me/player?market=${MARKET}`));
  } catch (error) {
    explain(error);
  }
}

export type PlayerCommand =
  | { action: 'play' | 'pause' | 'next' | 'previous' }
  /** One of your files is starting: Spotify stops if it is playing anywhere, and nothing happens if not. */
  | { action: 'hush' }
  | { action: 'seek'; positionMs: number }
  | { action: 'shuffle'; on: boolean }
  | { action: 'repeat'; mode: 'off' | 'track' | 'context' }
  /** A track (in its album, so the album plays on after it) or a whole album. */
  | {
      action: 'start';
      track?: string;
      album?: string;
      alone?: boolean;
      /** The device the last start went to (a mixed queue's next song): no looking it up again. */
      device?: string;
    }
  /** A track, or a whole album's tracks in order, after what is queued (long-press, Add to queue). */
  | { action: 'queue'; track?: string; album?: string };

/** What kind of device the command was sent from, so the music starts there. */
export type Origin = 'phone' | 'computer';

const KIND: Record<Origin, string> = { phone: 'Smartphone', computer: 'Computer' };

export type Device = { id: string | null; type: string; is_active: boolean; is_restricted: boolean };

/** Devices for one person: a phone, a computer, a tablet. Never chosen for you: a TV, a speaker, a car. */
const PERSONAL = new Set(['Smartphone', 'Computer', 'Tablet']);

/**
 * The device to play on: one like the one the command came from (a tap on
 * the phone plays on the phone), else a phone, computer or tablet of yours
 * (the active one first). Never the living room TV or a speaker unless you
 * are already playing there (target leaves music playing where it is):
 * Spotify lists those all day, and starting on them unasked woke the TV
 * (11 Dec). With no device of your own open, it says to open Spotify.
 */
export function pickDevice(devices: Device[], from?: Origin): Device | null {
  const usable = devices.filter((d) => d.id && !d.is_restricted && PERSONAL.has(d.type));
  return (
    (from && usable.find((d) => d.type === KIND[from])) ??
    usable.find((d) => d.is_active) ??
    usable.find((d) => d.type === 'Smartphone') ??
    usable[0] ??
    null
  );
}

async function someDevice(client: SpotifyClient, from?: Origin): Promise<string> {
  const { devices } = await client.get<{ devices: Device[] }>('/me/player/devices');
  console.log('Spotify devices', JSON.stringify(devices.map((d) => ({ type: d.type, active: d.is_active, restricted: d.is_restricted }))));
  const pick = pickDevice(devices, from);
  if (!pick) throw new PlayerError('Open Spotify on your phone or computer first, so there is somewhere to play.', 'no-device');
  return pick.id!;
}

/**
 * Where a start (or a play from paused) should go. Music already playing
 * stays where it is: someone listening on the TV meant to. Otherwise
 * Spotify left to itself resumes on the last device used (the living room
 * TV, often), so the device the command came from is named instead.
 */
async function target(client: SpotifyClient, from: Origin | undefined): Promise<string | undefined> {
  if (!from) return undefined;
  // Both at once: a mixed queue's songs start on this, and each round trip is heard as a gap (11 Dec).
  const [playback, device] = await Promise.all([
    client.get<{ is_playing?: boolean } | undefined>('/me/player').catch(() => undefined),
    someDevice(client, from).catch(() => undefined),
  ]);
  return playback?.is_playing ? undefined : device;
}

/**
 * The album a Spotify track is on, so one song started plays on through its
 * album rather than stopping when it ends (17 Nov). Undefined if Spotify
 * cannot say: the song alone, as before.
 */
async function albumOf(client: SpotifyClient, track: string): Promise<string | undefined> {
  const found = await client.get<{ album?: { id?: string } } | undefined>(`/tracks/${track}`).catch(() => undefined);
  return found?.album?.id ?? undefined;
}

/** An album's tracks on Spotify, in order (the first fifty: Spotify's page). */
async function albumTrackIds(client: SpotifyClient, album: string): Promise<string[]> {
  const page = await client.get<{ items: { id: string | null }[] }>(`/albums/${album}/tracks?limit=50&market=${MARKET}`);
  return page.items.flatMap((t) => (t.id ? [t.id] : []));
}

/** Carries out a command; for a start, answers the device it went to (undefined: wherever was playing). */
export async function control(client: SpotifyClient, command: PlayerCommand, from?: Origin): Promise<string | undefined> {
  // Your own file starting while Spotify plays on from its app (Cillian, 15 Dec:
  // "the spotify song doesnt stop"). Asked first, so a Spotify already quiet is
  // left alone rather than refusing a pause; and never an error, since the file
  // plays either way.
  if (command.action === 'hush') {
    const playback = await client.get<{ is_playing?: boolean } | undefined>('/me/player').catch(() => undefined);
    if (playback?.is_playing) await client.put('/me/player/pause', undefined).catch(() => undefined);
    return undefined;
  }
  // A song started on its own plays inside its album (looked up once, not on each try).
  // One a mixed queue starts (alone) plays by itself: the queue says what follows.
  const album =
    command.action === 'start' && !command.alone ? (command.album ?? (command.track ? await albumOf(client, command.track) : undefined)) : undefined;
  // An album queued goes in song by song, in its order: Spotify's queue takes one track a request.
  const queued =
    command.action === 'queue' ? (command.album ? await albumTrackIds(client, command.album) : command.track ? [command.track] : []) : [];
  const send = async (deviceId?: string) => {
    const device = deviceId ? `device_id=${deviceId}` : '';
    const q = (extra: string) => [extra, device].filter(Boolean).join('&');
    switch (command.action) {
      case 'play':
        return client.put(`/me/player/play?${q('')}`, undefined);
      case 'pause':
        return client.put(`/me/player/pause?${q('')}`, undefined);
      case 'next':
        return client.post(`/me/player/next?${q('')}`, undefined);
      case 'previous':
        return client.post(`/me/player/previous?${q('')}`, undefined);
      case 'seek':
        return client.put(`/me/player/seek?${q(`position_ms=${Math.max(0, Math.round(command.positionMs))}`)}`, undefined);
      case 'shuffle':
        return client.put(`/me/player/shuffle?${q(`state=${command.on}`)}`, undefined);
      case 'repeat':
        return client.put(`/me/player/repeat?${q(`state=${command.mode}`)}`, undefined);
      case 'queue':
        for (const track of queued) await client.post(`/me/player/queue?${q(`uri=${encodeURIComponent(`spotify:track:${track}`)}`)}`, undefined);
        return;
      case 'start': {
        const body = album
          ? { context_uri: `spotify:album:${album}`, ...(command.track ? { offset: { uri: `spotify:track:${command.track}` } } : {}) }
          : { uris: [`spotify:track:${command.track}`] };
        return client.put(`/me/player/play?${q('')}`, body);
      }
    }
  };
  const starting = command.action === 'start' || command.action === 'play';
  try {
    // A device named by the player (where its last song went) needs no looking up.
    const named = command.action === 'start' ? command.device : undefined;
    const device = named ?? (starting ? await target(client, from) : undefined);
    // Where a start went, for the logs (17 Nov: a mixed playlist's song was taken and never played).
    if (command.action === 'start') console.log('Spotify start', JSON.stringify({ track: command.track, album, alone: command.alone ?? false, from, device: device ?? 'active' }));
    await send(device);
    return device;
  } catch (error) {
    // Nothing active (Spotify not playing anywhere just now): wake a device and try once more.
    if (error instanceof SpotifyError && error.status === 404) {
      try {
        const woken = await someDevice(client, from);
        await send(woken);
        return woken;
      } catch (again) {
        explain(again);
      }
    }
    explain(error);
  }
}
