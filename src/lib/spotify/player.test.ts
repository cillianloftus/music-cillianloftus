import { describe, expect, it } from 'vitest';
import { SpotifyError, type SpotifyClient } from './client';
import { control, PlayerError, toState } from './player';

const playback = {
  is_playing: true,
  progress_ms: 61_000,
  shuffle_state: false,
  repeat_state: 'off' as const,
  currently_playing_type: 'track' as const,
  device: { id: 'phone', name: 'Pixel 8', type: 'Smartphone', volume_percent: 70 },
  item: {
    id: 'x'.repeat(22),
    name: 'ice the bruise',
    duration_ms: 175_000,
    artists: [{ id: 'a', name: 'Dev Lemons' }],
    album: {
      id: 'y'.repeat(22),
      name: 'hunting what we already killed',
      images: [
        { url: 'small', width: 64 },
        { url: 'large', width: 640 },
      ],
    },
  },
};

/** A client that fails the first call with `first`, recording every call. */
function fakeClient(first?: SpotifyError, devices: unknown[] = [{ id: 'laptop', type: 'Computer', is_active: false, is_restricted: false }, { id: 'phone', type: 'Smartphone', is_active: false, is_restricted: false }]) {
  const calls: [string, string, unknown][] = [];
  let failed = false;
  const call = (method: string) => async (path: string, body?: unknown) => {
    calls.push([method, path, body]);
    if (path === '/me/player/devices') return { devices };
    if (path.startsWith('/tracks/')) return { album: { id: 'b'.repeat(22) } };
    if (first && !failed) {
      failed = true;
      throw first;
    }
    return undefined;
  };
  return { calls, client: { get: call('GET'), put: call('PUT'), post: call('POST') } as unknown as SpotifyClient };
}

describe('now playing', () => {
  it('reads Spotify’s playback into what the page needs, the largest cover first', () => {
    expect(toState(playback, 1000)).toEqual({
      playing: true,
      progressMs: 61_000,
      at: 1000,
      shuffle: false,
      repeat: 'off',
      device: { name: 'Pixel 8', type: 'Smartphone' },
      track: {
        spotifyId: 'x'.repeat(22),
        title: 'ice the bruise',
        artists: ['Dev Lemons'],
        artistIds: ['a'],
        album: 'hunting what we already killed',
        albumSpotifyId: 'y'.repeat(22),
        art: 'large',
        durationMs: 175_000,
      },
    });
    expect(toState(undefined)).toBeNull();
    expect(toState({ ...playback, currently_playing_type: 'episode' })!.track).toBeNull();
  });

  it('starts a track inside its album, so the album plays on', async () => {
    const { client, calls } = fakeClient();
    await control(client, { action: 'start', track: 't'.repeat(22), album: 'a'.repeat(22) });
    expect(calls).toEqual([['PUT', '/me/player/play?', { context_uri: `spotify:album:${'a'.repeat(22)}`, offset: { uri: `spotify:track:${'t'.repeat(22)}` } }]]);
  });

  it('starts a song given on its own inside the album Spotify has it on, so the music goes on', async () => {
    const { client, calls } = fakeClient();
    await control(client, { action: 'start', track: 't'.repeat(22) });
    expect(calls).toEqual([
      ['GET', `/tracks/${'t'.repeat(22)}`, undefined],
      ['PUT', '/me/player/play?', { context_uri: `spotify:album:${'b'.repeat(22)}`, offset: { uri: `spotify:track:${'t'.repeat(22)}` } }],
    ]);
  });

  it('starts a song alone when a mixed queue asks: the queue plays what follows', async () => {
    const { client, calls } = fakeClient();
    await control(client, { action: 'start', track: 't'.repeat(22), alone: true });
    expect(calls).toEqual([['PUT', '/me/player/play?', { uris: [`spotify:track:${'t'.repeat(22)}`] }]]);
  });

  it('queues a whole album, its songs in order, one request each', async () => {
    const { client, calls } = fakeClient();
    const album = 'a'.repeat(22);
    const tracks = ['1', '2', '3'].map((n) => n.repeat(22));
    const get = client.get;
    (client as { get: unknown }).get = async (path: string) =>
      path.startsWith(`/albums/${album}/tracks`) ? { items: tracks.map((id) => ({ id })) } : get(path);
    await control(client, { action: 'queue', album });
    expect(calls.map(([method, path]) => `${method} ${path}`)).toEqual(
      tracks.map((id) => `POST /me/player/queue?uri=${encodeURIComponent(`spotify:track:${id}`)}`),
    );
  });

  it('queues one song as before', async () => {
    const { client, calls } = fakeClient();
    await control(client, { action: 'queue', track: 't'.repeat(22) });
    expect(calls).toEqual([['POST', `/me/player/queue?uri=${encodeURIComponent(`spotify:track:${'t'.repeat(22)}`)}`, undefined]]);
  });

  it('wakes a phone when nothing is playing anywhere, and tries once more', async () => {
    const { client, calls } = fakeClient(new SpotifyError('no active device', 404));
    await control(client, { action: 'start', track: 't'.repeat(22) });
    expect(calls.map(([m, p]) => `${m} ${p}`)).toEqual([
      `GET /tracks/${'t'.repeat(22)}`,
      'PUT /me/player/play?',
      'GET /me/player/devices',
      'PUT /me/player/play?device_id=phone',
    ]);
  });

  it('starts on the phone it was tapped on, not the TV Spotify used last', async () => {
    const devices = [
      { id: 'tv', type: 'TV', is_active: true, is_restricted: false },
      { id: 'phone', type: 'Smartphone', is_active: false, is_restricted: false },
    ];
    const { client, calls } = fakeClient(undefined, devices);
    await control(client, { action: 'start', album: 'a'.repeat(22) }, 'phone');
    expect(calls.map(([m, p]) => `${m} ${p}`)).toEqual(['GET /me/player', 'GET /me/player/devices', 'PUT /me/player/play?device_id=phone']);
  });

  it('leaves music already playing where it is', async () => {
    const { client, calls } = fakeClient();
    (client as unknown as { get: (path: string) => Promise<unknown> }).get = async (path: string) => {
      calls.push(['GET', path, undefined]);
      return { is_playing: true };
    };
    await control(client, { action: 'start', track: 't'.repeat(22) }, 'phone');
    // Devices are asked alongside (a start not to wait on two round trips), but the play names none.
    expect(calls.map(([m, p]) => `${m} ${p}`)).toEqual([`GET /tracks/${'t'.repeat(22)}`, 'GET /me/player', 'GET /me/player/devices', 'PUT /me/player/play?']);
  });

  it('goes straight to the device it is given, asking nothing first (11 Dec: slow hand-overs)', async () => {
    const { client, calls } = fakeClient();
    const went = await control(client, { action: 'start', track: 't'.repeat(22), alone: true, device: 'phone-device-1' }, 'phone');
    expect(went).toBe('phone-device-1');
    expect(calls.map(([m, p]) => `${m} ${p}`)).toEqual(['PUT /me/player/play?device_id=phone-device-1']);
  });

  it('says plainly why it cannot', async () => {
    await expect(control(fakeClient(new SpotifyError('Insufficient client scope', 403)).client, { action: 'next' })).rejects.toMatchObject({ reason: 'scope' });
    await expect(control(fakeClient(new SpotifyError('Player command failed: Premium required', 403)).client, { action: 'next' })).rejects.toMatchObject({ reason: 'premium' });
    await expect(control(fakeClient(new SpotifyError('no device', 404), []).client, { action: 'play' })).rejects.toBeInstanceOf(PlayerError);
  });
});

describe('the device a start goes to', () => {
  const d = (type: string, is_active = false) => ({ id: `${type}-1`, type, is_active, is_restricted: false });
  it('is never the TV or a speaker on its own (11 Dec)', async () => {
    const { pickDevice } = await import('./player');
    expect(pickDevice([d('TV', true), d('Speaker')], 'phone')).toBeNull();
    expect(pickDevice([d('TV', true), d('Smartphone')], 'computer')?.type).toBe('Smartphone');
    expect(pickDevice([d('Computer'), d('Smartphone')], 'phone')?.type).toBe('Smartphone');
    expect(pickDevice([d('TV', true), d('Computer', true), d('Smartphone')], 'computer')?.type).toBe('Computer');
  });
});

describe('hush, as one of your files starts', () => {
  const asking = (playing: boolean) => {
    const calls: [string, string][] = [];
    const call = (method: string) => async (path: string) => {
      calls.push([method, path]);
      return path === '/me/player' ? { is_playing: playing } : undefined;
    };
    return { calls, client: { get: call('GET'), put: call('PUT'), post: call('POST') } as unknown as SpotifyClient };
  };

  it('pauses Spotify when it is playing', async () => {
    const { calls, client } = asking(true);
    await control(client, { action: 'hush' });
    expect(calls).toEqual([
      ['GET', '/me/player'],
      ['PUT', '/me/player/pause'],
    ]);
  });

  it('leaves a quiet Spotify alone, and never fails', async () => {
    const { calls, client } = asking(false);
    await control(client, { action: 'hush' });
    expect(calls).toEqual([['GET', '/me/player']]);
    const broken = fakeClient(new SpotifyError('down', 503)).client;
    await expect(control(broken, { action: 'hush' })).resolves.toBeUndefined();
  });
});
