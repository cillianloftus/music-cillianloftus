import type { APIRoute } from 'astro';
import { z } from 'zod';
import { ReauthorizationRequired, SpotifyNotConfigured, spotifyFor } from '../../../lib/spotify/client';
import { libraryNames } from '../../../lib/now-names';
import { control, nowPlaying, PlayerError, upNext, type PlayerCommand } from '../../../lib/spotify/player';

/**
 * Now playing, for the signed-in listener: GET is what Spotify is playing,
 * POST a command (play, pause, next, previous, seek, shuffle, repeat,
 * start a track or album, or queue one). Behind Access like every /api/write route.
 * Polled every few seconds: beyond the token, only the song's library
 * names, by Spotify id, held in the Worker (now-names.ts).
 */

const spotifyId = z.string().regex(/^[A-Za-z0-9]{22}$/);
const command = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['play', 'pause', 'next', 'previous', 'hush']) }),
  z.object({ action: z.literal('seek'), positionMs: z.number().int().min(0).max(24 * 3_600_000) }),
  z.object({ action: z.literal('shuffle'), on: z.boolean() }),
  z.object({ action: z.literal('repeat'), mode: z.enum(['off', 'track', 'context']) }),
  z
    .object({ action: z.literal('queue'), track: spotifyId.optional(), album: spotifyId.optional() })
    .refine((c) => c.track || c.album, 'A track or an album to queue.'),
  z
    // alone: the song by itself, not its album (a mixed queue plays what follows itself).
    .object({
      action: z.literal('start'),
      track: spotifyId.optional(),
      album: spotifyId.optional(),
      alone: z.boolean().optional(),
      device: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/).optional(),
    })
    .refine((c) => c.track || c.album, 'A track or an album to start.'),
]);

function failure(error: unknown): Response {
  if (error instanceof PlayerError) return Response.json({ error: error.message, reason: error.reason }, { status: 409 });
  if (error instanceof ReauthorizationRequired || error instanceof SpotifyNotConfigured) {
    return Response.json({ error: 'Connect Spotify on Manage › Spotify first.', reason: 'scope' }, { status: 409 });
  }
  console.error('Player failed', error);
  return Response.json({ error: 'Spotify could not be reached.', reason: 'other' }, { status: 502 });
}

export const GET: APIRoute = async ({ locals, url }) => {
  const user = locals.user;
  if (!user) return new Response(null, { status: 401 });
  try {
    const client = spotifyFor(user.id);
    // ?next=1 also asks Spotify's queue, side by side so it costs no time.
    const [state, next] = await Promise.all([nowPlaying(client), url.searchParams.has('next') ? upNext(client) : undefined]);
    if (state && next !== undefined) state.next = next;
    // A song in the library goes by the library's names (now-names.ts), not Spotify's.
    const names = state?.track ? await libraryNames(state.track).catch(() => null) : null;
    if (state?.track && names) {
      state.track.title = names.title;
      if (names.artists.length) state.track.artists = names.artists;
      if (names.album) state.track.album = names.album;
    }
    return Response.json(state, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return failure(error);
  }
};

export const POST: APIRoute = async ({ request, locals }) => {
  const user = locals.user;
  if (!user) return new Response(null, { status: 401 });
  const parsed = command.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'Not a command this player knows.' }, { status: 400 });
  try {
    const client = spotifyFor(user.id);
    // Started from a phone, it plays on the phone (player.ts, target).
    const mobile = request.headers.get('sec-ch-ua-mobile') === '?1' || /Mobi|Android|iPhone|iPad/i.test(request.headers.get('user-agent') ?? '');
    const device = await control(client, parsed.data as PlayerCommand, mobile ? 'phone' : 'computer');
    // Spotify takes a moment to change track; the page polls again shortly. The device, for the next start.
    return Response.json({ ok: true, device: device ?? null });
  } catch (error) {
    return failure(error);
  }
};
