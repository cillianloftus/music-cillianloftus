import type { APIRoute } from 'astro';
import { removeImage } from '../../../../lib/release-images';

/** Removes one of an edition's pictures besides its front (a back cover, a booklet page). */
export const POST: APIRoute = async ({ request, redirect }) => {
  const form = await request.formData();
  const id = form.get('id')?.toString() ?? '';
  await removeImage(form.get('image')?.toString() ?? '', form.get('edition')?.toString() ?? '');
  return redirect(`/edit/album/${id}?${new URLSearchParams({ done: 'Picture removed.' })}#cover`, 303);
};
