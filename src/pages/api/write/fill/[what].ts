import type { APIRoute } from 'astro';
import { fillSongLinks } from '../../../../lib/genius';
import { fillPopularity } from '../../../../lib/popularity';
import { fillAlbumSoundFromDeezer } from '../../../../lib/sources/deezer';
import { fillAlbumsMoreFromMusicBrainz } from '../../../../lib/sources/musicbrainz-more';
import { enrichArtists } from '../../../../lib/artists';
import { fillArtistsFromWiki } from '../../../../lib/sources/wikipedia';
import { lookForImages } from '../../../../lib/release-images';
import { deriveAlbumGenres } from '../../../../lib/genres';
import { foldStrandedSongs } from '../../../../lib/editions';
import { removeCleanEditions } from '../../../../lib/clean';
import { fillStandInArt } from '../../../../lib/stand-in-art';
import { fillGenreAbout } from '../../../../lib/genre-about';
import { fillDescriptorsLibrary } from '../../../../lib/descriptor-sources';

/**
 * One round of a fill the nightly run does a little at a time, for
 * catching up the whole library at once: answers with what it did and how
 * many are left, so it can be called until none are.
 */
const FILLS: Record<string, () => Promise<{ left: number }>> = {
  // Samples and interpolations, for tracks matched on Genius before links were kept.
  links: () => fillSongLinks({ budgetMs: 25_000, limit: 120 }),
  // Tempo, loudness and explicit, album by album.
  sound: () => fillAlbumSoundFromDeezer({ budgetMs: 25_000, limit: 60 }),
  // Everyone's listens on ListenBrainz.
  popularity: () => fillPopularity({ budgetMs: 25_000, batches: 40 }),
  // Track genres and kinds, labels, lists and awards: two MusicBrainz requests an album.
  musicbrainz: () => fillAlbumsMoreFromMusicBrainz({ budgetMs: 25_000, limit: 30 }),
  // Every artist's details from MusicBrainz (and then Wikidata): one a second.
  artists: () => enrichArtists({ budgetMs: 25_000, limit: 30, count: true }),
  // Awards, labels, influences and more from Wikidata, for artists whose id is known.
  wikidata: () => fillArtistsFromWiki({ budgetMs: 25_000, limit: 60 }),
  // Back covers, booklets and discs of physical editions, from the Cover Art Archive.
  pictures: () => lookForImages({ budgetMs: 25_000 }),
  // Album genres from their songs, as the nightly run does (one pass, nothing left after).
  'album-genres': async () => ({ derived: await deriveAlbumGenres(), left: 0 }),
  // Songs left on no album by a removed edition, folded into their twin on one.
  stranded: () => foldStrandedSongs(),
  // Clean editions swapped for the edition as released (clean.ts).
  clean: () => removeCleanEditions(),
  // A cover for what has none: the released version's for a demo, else the artist's picture.
  'stand-in-art': () => fillStandInArt(),
  // What each genre is, from Wikipedia.
  'genre-about': () => fillGenreAbout(),
  // Type and Mood for albums already here, rated ones first.
  descriptors: () => fillDescriptorsLibrary({ budgetMs: 25_000 }),
};

export const POST: APIRoute = async ({ params }) => {
  const fill = FILLS[params.what ?? ''];
  if (!fill) return new Response('Unknown fill.', { status: 404 });
  return Response.json(await fill());
};
