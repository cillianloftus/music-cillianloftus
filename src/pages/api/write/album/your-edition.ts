import type { APIRoute } from 'astro';
import { setListenEdition } from '../../../../lib/editions';

/** Makes an edition yours (the album page opens on it, Play plays it), or goes back to the standard. */
export const POST: APIRoute = async ({ request, redirect }) => {
  const form = await request.formData();
  const album = form.get('album')?.toString() ?? '';
  const release = form.get('release')?.toString() || null;
  if (!(await setListenEdition(album, release))) return new Response('That edition is not one of this album’s.', { status: 422 });
  return redirect(`/album/${album}#tracklist-heading`, 303);
};
