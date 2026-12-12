import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { deriveAlbumGenres } from '../../../../lib/genres';
import { batchCredit } from '../../../../lib/credits';
import { createEdition, newEdition } from '../../../../lib/editions';
import { COVER_SOURCE_NAMES, coverSources, findCover, listOf } from '../../../../lib/covers';
import { mergeAlbums, mergeAlbumsIdentical } from '../../../../lib/merge';
import { ReviewError } from '../../../../lib/review';
import { storeArchiveImages } from '../../../../lib/release-images';
import { editEdition, editionEdit, albumEdit, creditWriter, editAlbum, EditError } from '../../../../lib/edits';
import { setAlbumDescriptors } from '../../../../lib/descriptors';
import { removeEdition } from '../../../../lib/editions';

/** Saves an album's details, or credits a writer across it. Back to the edit page. */
export const POST: APIRoute = async ({ request, redirect, locals }) => {
  const data = await request.formData();
  const form = Object.fromEntries(data) as Record<string, string>;
  const tracks = data.getAll('track').map(String);
  const id = form.id ?? '';
  const back = (params: Record<string, string>, at = '') => redirect(`/edit/album/${id}?${new URLSearchParams(params)}${at}`, 303);
  try {
    if (form.intent === 'batch_credit') {
      const n = await batchCredit(locals.user!.id, id, {
        recordingIds: tracks,
        role: form.role ?? '',
        name: form.who ?? '',
        mode: form.mode === 'remove' ? 'remove' : 'add',
      });
      return back({ done: `${form.mode === 'remove' ? 'Removed from' : 'Added to'} ${n} ${n === 1 ? 'track' : 'tracks'}.` });
    }
    if (form.intent === 'add_edition') {
      const parsed = newEdition.safeParse(form);
      if (!parsed.success) return back({ error: parsed.error.issues[0]?.message ?? 'Check the fields.' });
      const made = await createEdition(id, parsed.data);
      return back({
        done: `Edition added: ${made.matched} ${made.matched === 1 ? 'track' : 'tracks'} already on the album${made.created ? `, ${made.created} new` : ''}.`,
      });
    }
    if (form.intent === 'cover') {
      const found = await findCover(form.edition ?? '', { replace: true });
      // And its back, booklet and disc, when the archive keeps them.
      const release = await env.DB.prepare('SELECT mbid FROM release WHERE id = ?').bind(form.edition ?? '').first<{ mbid: string | null }>();
      if (release?.mbid) await storeArchiveImages(form.edition!, release.mbid).catch((error) => console.warn('Release pictures failed', error));
      // Not found: where it looked, and where it could not.
      const sources = found ? null : await coverSources(form.edition ?? '');
      return back(
        found
          ? { done: `Cover found on ${COVER_SOURCE_NAMES[found]}.` }
          : {
              error: [
                `No cover found on ${listOf(sources!.asked)}.`,
                sources!.skipped.length ? `Not asked: ${listOf(sources!.skipped)}.` : null,
                'Paste a link to one, or upload a file.',
              ]
                .filter(Boolean)
                .join(' '),
            },
        '#cover',
      );
    }
    if (form.intent === 'remove_edition') {
      const { folded } = await removeEdition(id, form.edition ?? '');
      return back({ done: `Edition removed.${folded ? ` ${folded} ${folded === 1 ? 'song only it had was' : 'songs only it had were'} folded into the same ${folded === 1 ? 'song' : 'songs'} on another edition.` : ''}` });
    }
    if (form.intent === 'edition') {
      const parsed = editionEdit.safeParse(form);
      if (!parsed.success) return back({ error: parsed.error.issues[0]?.message ?? 'Check the fields.' });
      await editEdition(locals.user!.id, id, parsed.data);
      return back({ done: `Saved ${parsed.data.edition_title}.` });
    }
    if (form.intent === 'fold') {
      if (!form.into) return back({ error: 'Choose the album it belongs to.' });
      // The same release twice (a single from MusicBrainz and from Spotify): one album, one edition.
      await (form.how === 'identical' ? mergeAlbumsIdentical(form.into, id) : mergeAlbums(form.into, id));
      return redirect(`/album/${form.into}?edited=1`, 303);
    }
    if (form.intent === 'credit_writer') {
      const n = await creditWriter(id, form.writer ?? '');
      return back({ done: `Credited on ${n} ${n === 1 ? 'track' : 'tracks'}.` });
    }
    const parsed = albumEdit.safeParse(form);
    if (!parsed.success) return back({ error: parsed.error.issues[0]?.message ?? 'Check the fields.' });
    await editAlbum(locals.user!.id, id, parsed.data);
    // Type and Mood (0088, 0089): set as typed.
    if (typeof form.album_types === 'string') await setAlbumDescriptors(id, 'type', form.album_types);
    if (typeof form.moods === 'string') await setAlbumDescriptors(id, 'mood', form.moods);
    // Albums that borrow their genres from this one's tracks follow at once.
    await deriveAlbumGenres(undefined, { albums: [id] });
    return redirect(`/album/${id}?edited=1`, 303);
  } catch (error) {
    if (error instanceof EditError || error instanceof ReviewError) return back({ error: error.message });
    console.error('Album edit failed', error);
    return back({ error: 'That could not be saved.' });
  }
};
