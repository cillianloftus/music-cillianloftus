import type { APIRoute } from 'astro';
import { dismissSuggestion } from '../../../lib/artist-suggestions';
import { kickJobs } from '../../../lib/jobs/runner';
import { dismissNewRelease, importNewReleases, lookForNewReleases } from '../../../lib/new-releases';

/**
 * New releases and artists to bring in (NewReleases.astro,
 * ArtistSuggestions.astro): import one new release or all of them, turn
 * one down, turn an artist down, or look for new releases now. With fetch
 * it answers in JSON for the card to show what happened; without, it goes
 * back where it came from.
 */
export const POST: APIRoute = async ({ request, redirect, locals }) => {
  const form = await request.formData();
  const json = request.headers.get('accept')?.includes('application/json');
  const value = (k: string) => form.get(k)?.toString() ?? '';
  const back = new URL(request.headers.get('referer') ?? '/', 'http://x').pathname;
  const answer = (body: Record<string, unknown>, status = 200) => (json ? Response.json(body, { status }) : redirect(`${back}${body.message ? `?done=${encodeURIComponent(String(body.message))}` : ''}`, 303));
  try {
    switch (value('intent')) {
      case 'import': {
        const all = value('id') === '';
        const { queued } = await importNewReleases(all ? undefined : [value('id')]);
        if (queued) kickJobs(locals.cfContext);
        return answer({ queued, message: queued ? `${queued} ${queued === 1 ? 'release' : 'releases'} on the way.` : 'Already here.' });
      }
      case 'dismiss':
        await dismissNewRelease(value('id'));
        return answer({ message: 'Not offered again.' });
      case 'dismiss_artist':
        await dismissSuggestion(value('key'));
        return answer({ message: 'Not suggested again.' });
      case 'check': {
        const { looked, found } = await lookForNewReleases({ budgetMs: 20_000, limit: 25 });
        return answer({ looked, found, message: `Looked at ${looked} ${looked === 1 ? 'artist' : 'artists'}: ${found ? `${found} new` : 'nothing new'}.` });
      }
      default:
        return answer({ error: 'Unknown action.' }, 400);
    }
  } catch (error) {
    console.error('Discover action failed', error);
    return answer({ error: 'That did not work. Try again in a moment.' }, 500);
  }
};
