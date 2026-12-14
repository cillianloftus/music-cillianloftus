import type { APIRoute } from 'astro';
import { buildToday, pushToday, storedToday } from '../../../lib/today-playlist';

/**
 * Today's playlist (today-playlist.ts): made again (intent=rebuild), and
 * either way sent to Spotify. The night's tasks do both each morning; this
 * is for doing it now. The owner's alone.
 */
export const POST: APIRoute = async ({ request, locals, redirect }) => {
  const user = locals.user;
  if (!user?.is_owner) return new Response('Only the owner’s.', { status: 403 });
  const form = await request.formData();
  if (form.get('intent') === 'rebuild') await buildToday(user.id, new Date(), await storedToday());
  const today = await pushToday(user.id);
  const sent = today.spotify.error ? `error=${encodeURIComponent(today.spotify.error)}` : `sent=${today.spotify.pushed}`;
  return redirect(`/today?${sent}`, 303);
};
