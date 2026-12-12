import type { APIRoute } from 'astro';
import { ownerId } from '../../../../lib/auth/user';
import { fillLength } from '../../../../lib/audio';

/**
 * A song's length as the player found it playing your file, for songs that
 * had none (fillLength: only a gap is filled). The owner's only.
 */
export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.user || locals.user.id !== (await ownerId())) return new Response(null, { status: 403 });
  const body = (await request.json().catch(() => null)) as { recording?: unknown; ms?: unknown } | null;
  if (typeof body?.recording !== 'string' || typeof body.ms !== 'number') return Response.json({ error: 'A song and its length.' }, { status: 400 });
  return Response.json({ filled: await fillLength(body.recording, body.ms) });
};
