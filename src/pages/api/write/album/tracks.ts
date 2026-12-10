import type { APIRoute } from 'astro';
import { saveSheet, sheetChanges } from '../../../../lib/album-tracks';
import { EditError } from '../../../../lib/edits';
import { TrackKindError } from '../../../../lib/track-kinds';

/**
 * The track sheet on Edit album (TrackGrid.astro): a batch of cell edits,
 * or one credit across ticked tracks, as JSON. Answers with the tracks as
 * they now stand, or what was wrong in words.
 */
export const POST: APIRoute = async ({ request, locals }) => {
  const body = (await request.json().catch(() => null)) as { album?: unknown } | null;
  const album = typeof body?.album === 'string' ? body.album : '';
  const parsed = sheetChanges.safeParse(body);
  if (!album || !parsed.success) return Response.json({ error: 'That change could not be read.' }, { status: 400 });
  try {
    return Response.json(await saveSheet(locals.user!.id, album, parsed.data));
  } catch (error) {
    if (error instanceof EditError || error instanceof TrackKindError) return Response.json({ error: error.message }, { status: 422 });
    console.error('Track sheet save failed', error);
    return Response.json({ error: 'That could not be saved.' }, { status: 500 });
  }
};
