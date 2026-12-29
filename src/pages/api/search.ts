import type { APIRoute } from 'astro';
import { ownerId } from '../../lib/auth/user';
import { search, searchable, viewerOf } from '../../lib/search';

/** One result as a row: what it is called, a line about it, and its picture (a person's, or a cover). */
interface Row {
  href: string;
  title: string;
  detail: string;
  art: string | null;
  image?: string | null;
  score?: number | null;
  /** An artist with no releases here: shown after everything else. */
  empty?: boolean;
}

/**
 * Search results for the overlay, as small JSON: the one that stands out,
 * then a few artists, albums, tracks and other places, with what each row
 * shows. Public, like the pages it links to.
 */
export const GET: APIRoute = async ({ url, locals }) => {
  const q = url.searchParams.get('q')?.trim() ?? '';
  const canImport = Boolean(locals.user);
  // The panel has just opened: have the scores every search reads at hand for the first one.
  if (url.searchParams.has('warm')) {
    await viewerOf(locals.user?.id ?? (await ownerId()));
    return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  }
  if (!searchable(q)) return Response.json({ q, canImport, corrected: null, top: null, artists: [], albums: [], tracks: [], places: [] });
  const viewerId = locals.user?.id ?? (await ownerId());
  const found = await search(q, viewerId);
  const by = (credits: { name: string }[]) => credits.map((c) => c.name).join(', ');
  const rounded = (score: number | null | undefined) => (score == null ? null : Math.round(score));

  const artists = found.artists.map(
    (a): Row => ({ href: `/artist/${a.id}`, title: a.name, detail: `${a.releases} ${a.releases === 1 ? 'release' : 'releases'}`, art: a.art_key, image: a.image_key, empty: a.releases === 0 }),
  );
  const albums = found.albums.map(
    (a): Row => ({
      href: `/album/${a.id}`,
      title: a.title,
      detail: [by(a.credits), a.first_release_date?.slice(0, 4)].filter(Boolean).join(' · '),
      art: a.art_key,
      score: rounded(a.quality_score),
    }),
  );
  const tracks = found.tracks.map(
    (t): Row => ({ href: `/track/${t.id}`, title: t.title, detail: [by(t.credits), t.album_title].filter(Boolean).join(' · '), art: t.art_key, score: rounded(t.quality_score) }),
  );
  const places = found.places.map((p): Row => ({ href: p.href, title: p.name, detail: p.kind, art: null }));

  // The one that stands out says what it is: the others sit under a heading that does.
  const kinds: [string, Row[]][] = [
    ['Artist', artists],
    ['Album', albums],
    ['Song', tracks],
    ['', places],
  ];
  const top = kinds.flatMap(([kind, rows]) => rows.filter((r) => r.href === found.top).map((r) => ({ ...r, detail: [kind, r.detail].filter(Boolean).join(' · ') })))[0] ?? null;
  return Response.json(
    { q, canImport, corrected: found.corrected, top, artists: artists.slice(0, 4), albums: albums.slice(0, 5), tracks: tracks.slice(0, 6), places },
    { headers: { 'cache-control': 'no-store' } },
  );
};
