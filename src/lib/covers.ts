/**
 * Finding an edition's cover again, best source first: its own scan on the
 * Cover Art Archive, then Apple Music, then its Spotify album, then Genius
 * (through its songs: releases made by hand often have no other), then
 * (only if it is no other edition's) the album-wide front. Also any image
 * by its address, for a cover found by hand.
 */

import { env } from 'cloudflare:workers';
import { ownerId } from './auth/user';
import { ART_SIZES, artKeyFor, storeCoverArt } from './import/coverart';
import { itunesCover } from './sources/itunes';
import { storeSpotifyArt } from './import/spotify';
import { fetchSpotifyAlbum } from './spotify/album';
import { connection, spotifyFor } from './spotify/client';
import { geniusAlbumCover, geniusToken } from './genius';
import { isStandInKey } from './stand-in-art';

export type CoverSource = 'cover art archive' | 'itunes' | 'spotify' | 'genius' | null;

/** Where each source is named on the page. */
export const COVER_SOURCE_NAMES: Record<Exclude<CoverSource, null>, string> = {
  'cover art archive': 'the Cover Art Archive',
  itunes: 'Apple Music',
  spotify: 'Spotify',
  genius: 'Genius',
};

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

export class CoverError extends Error {}

/**
 * Stores any image (PNG, JPEG, WebP) as an edition's cover: cropped square
 * from the centre and made into the stored JPEG widths, as an upload is in
 * the browser. Never enlarged past the image's own size.
 */
export async function storeCoverFromImage(releaseId: string, url: string): Promise<void> {
  let address: URL;
  try {
    address = new URL(url.trim());
  } catch {
    throw new CoverError('That is not a link. Paste the image’s address, starting https://');
  }
  if (address.protocol !== 'https:' && address.protocol !== 'http:') throw new CoverError('That is not a web link.');
  const res = await fetch(address, { headers: { accept: 'image/*' } }).catch(() => null);
  if (!res?.ok) throw new CoverError('That link did not answer with an image. Right-click the picture and copy the image’s address.');
  if (!(res.headers.get('content-type') ?? '').startsWith('image/')) throw new CoverError('That link is a page, not an image. Right-click the picture and copy the image’s address.');
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new CoverError('That image is over 15 MB.');
  const made = await Promise.all(
    ART_SIZES.map(async (size) => {
      const out = await env.IMAGES.input(new Response(bytes).body!)
        .transform({ width: size, height: size, fit: 'cover', gravity: 'center' })
        .output({ format: 'image/jpeg', quality: 88 });
      return new Response(out.image()).arrayBuffer();
    }),
  ).catch(() => {
    throw new CoverError('That file could not be read as an image.');
  });
  const key = artKeyFor(releaseId);
  await Promise.all(ART_SIZES.map((size, i) => env.ASSET_STORE.put(`${key}/${size}.jpg`, made[i]!, { httpMetadata: { contentType: 'image/jpeg' } })));
  await env.DB.prepare(`UPDATE release SET art_key = ? WHERE id = ?`).bind(key, releaseId).run();
}

/** Genius's cover for the album this edition belongs to, found through its songs. */
async function geniusCover(releaseId: string): Promise<string | null> {
  const token = await geniusToken();
  if (!token) return null;
  const row = await env.DB.prepare(
    `SELECT g.title,
            (SELECT coalesce(c.credited_as, a.name) FROM artist_credit c JOIN artist a ON a.id = c.artist_id
             WHERE c.entity_type = 'release_group' AND c.entity_id = g.id AND c.role = 'primary' ORDER BY c.position LIMIT 1) AS artist,
            (SELECT json_group_array(title) FROM (SELECT r.title FROM track t JOIN recording r ON r.id = t.recording_id
                                                 WHERE t.release_id = x.id ORDER BY t.disc, t.position LIMIT 3)) AS tracks
     FROM release x JOIN release_group g ON g.id = x.release_group_id WHERE x.id = ?`,
  )
    .bind(releaseId)
    .first<{ title: string; artist: string | null; tracks: string }>();
  if (!row?.artist) return null;
  return geniusAlbumCover(token, { artist: row.artist, title: row.title, tracks: JSON.parse(row.tracks) as string[] });
}

/** Stores the three derivatives from an image URL template, as the archive's are stored. */
async function storeFromTemplate(releaseId: string, url: (size: number) => string): Promise<boolean> {
  const bodies = await Promise.all(
    ART_SIZES.map(async (size) => {
      const res = await fetch(url(size));
      return res.ok ? res.arrayBuffer() : null;
    }),
  );
  if (bodies.some((b) => !b)) return false;
  const key = artKeyFor(releaseId);
  await Promise.all(ART_SIZES.map((size, i) => env.ASSET_STORE.put(`${key}/${size}.jpg`, bodies[i]!, { httpMetadata: { contentType: 'image/jpeg' } })));
  await env.DB.prepare(`UPDATE release SET art_key = ? WHERE id = ?`).bind(key, releaseId).run();
  return true;
}

export async function findCover(releaseId: string, { replace }: { replace: boolean }): Promise<CoverSource> {
  const row = await env.DB.prepare(
    `SELECT x.mbid, x.spotify_id, x.art_key, g.mbid AS group_mbid, g.spotify_id AS group_spotify_id,
            (SELECT c.release_id FROM v_release_group_canonical c WHERE c.release_group_id = g.id) AS standard_id
     FROM release x JOIN release_group g ON g.id = x.release_group_id WHERE x.id = ?`,
  )
    .bind(releaseId)
    .first<{ mbid: string | null; spotify_id: string | null; art_key: string | null; group_mbid: string | null; group_spotify_id: string | null; standard_id: string }>();
  if (!row) return null;
  // A stand-in (stand-in-art.ts) is no cover: looked for as if there were none.
  if (row.art_key && !isStandInKey(row.art_key) && !replace) return null;

  // Each step stores a new version (artKeyFor); art_key is cleared so each step can set it.
  const clear = () => env.DB.prepare(`UPDATE release SET art_key = NULL WHERE id = ?`).bind(releaseId).run();

  if (row.mbid && row.group_mbid) {
    const had = row.art_key;
    if (had) await clear();
    const key = await storeCoverArt({ releaseId, releaseMbid: row.mbid, releaseGroupMbid: row.group_mbid, groupFallback: false });
    if (key) return 'cover art archive';
    if (had) await env.DB.prepare(`UPDATE release SET art_key = ? WHERE id = ?`).bind(had, releaseId).run();
  }

  // Apple's cover, at full size, for the album this edition belongs to.
  const names = await env.DB.prepare(
    `SELECT x.title, (SELECT coalesce(c.credited_as, a.name) FROM artist_credit c JOIN artist a ON a.id = c.artist_id
                      WHERE c.entity_type = 'release_group' AND c.entity_id = x.release_group_id AND c.role = 'primary' ORDER BY c.position LIMIT 1) AS artist
     FROM release x WHERE x.id = ?`,
  )
    .bind(releaseId)
    .first<{ title: string; artist: string | null }>();
  if (names?.artist) {
    const template = await itunesCover(names.artist, names.title).catch(() => null);
    if (template && (await storeFromTemplate(releaseId, template))) return 'itunes';
  }

  // The album's Spotify link names its standard edition's Spotify album.
  const spotifyId = row.spotify_id ?? (row.standard_id === releaseId ? row.group_spotify_id : null);
  const owner = await ownerId();
  if (spotifyId && owner && (await connection(owner))) {
    const album = await fetchSpotifyAlbum(spotifyFor(owner), spotifyId);
    const had = (await env.DB.prepare(`SELECT art_key FROM release WHERE id = ?`).bind(releaseId).first<{ art_key: string | null }>())?.art_key;
    if (had) await clear();
    await storeSpotifyArt(releaseId, album);
    const now = await env.DB.prepare(`SELECT art_key FROM release WHERE id = ?`).bind(releaseId).first<{ art_key: string | null }>();
    if (now?.art_key) return 'spotify';
    if (had) await env.DB.prepare(`UPDATE release SET art_key = ? WHERE id = ?`).bind(had, releaseId).run();
  }

  const genius = await geniusCover(releaseId).catch((error) => (console.warn('Genius cover failed', releaseId, error), null));
  if (genius) {
    try {
      await storeCoverFromImage(releaseId, genius);
      return 'genius';
    } catch (error) {
      console.warn('Genius cover could not be stored', releaseId, error);
    }
  }

  if ((!row.art_key || isStandInKey(row.art_key)) && row.mbid && row.group_mbid) {
    const key = await storeCoverArt({ releaseId, releaseMbid: row.mbid, releaseGroupMbid: row.group_mbid });
    if (key) return 'cover art archive';
  }
  return null;
}

/**
 * Which sources a cover look-up for this edition asks, and which it cannot
 * and why, so a look-up that finds nothing says so truthfully: "not found
 * on Genius" when Genius was never asked (no key on the live site) misled
 * (15 Nov).
 */
export async function coverSources(releaseId: string): Promise<{ asked: string[]; skipped: string[] }> {
  const row = await env.DB.prepare(
    `SELECT x.mbid, x.spotify_id, g.spotify_id AS group_spotify_id,
            (SELECT c.release_id FROM v_release_group_canonical c WHERE c.release_group_id = g.id) AS standard_id
     FROM release x JOIN release_group g ON g.id = x.release_group_id WHERE x.id = ?`,
  )
    .bind(releaseId)
    .first<{ mbid: string | null; spotify_id: string | null; group_spotify_id: string | null; standard_id: string }>();
  const asked: string[] = [];
  const skipped: string[] = [];
  if (row?.mbid) asked.push('the Cover Art Archive');
  else skipped.push('the Cover Art Archive (not on MusicBrainz)');
  asked.push('Apple Music');
  const spotifyId = row?.spotify_id ?? (row?.standard_id === releaseId ? row?.group_spotify_id : null);
  const owner = await ownerId();
  if (!spotifyId) skipped.push('Spotify (no Spotify album linked)');
  else if (!owner || !(await connection(owner))) skipped.push('Spotify (not connected)');
  else asked.push('Spotify');
  if (await geniusToken()) asked.push('Genius');
  else skipped.push('Genius (no key on Connections)');
  return { asked, skipped };
}

/** "Apple Music, Spotify and Genius". */
export function listOf(items: string[]): string {
  return items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items.at(-1)}` : (items[0] ?? '');
}

// ---------------------------------------------------------------------------
// Choosing a cover (12 Dec): every source's cover for an edition, side by
// side, on the review queue's Cover art tab; the one tapped is stored.

export type CoverOptionSource = 'cover art archive' | 'itunes' | 'spotify' | 'deezer' | 'genius';

export interface CoverOption {
  source: CoverOptionSource;
  /** A small copy to show. */
  preview: string;
}

/** Each source's name on a tile ("Cover Art Archive", not "the Cover Art Archive"). */
export const COVER_OPTION_NAMES: Record<CoverOptionSource, string> = {
  'cover art archive': 'Cover Art Archive',
  itunes: 'Apple Music',
  spotify: 'Spotify',
  deezer: 'Deezer',
  genius: 'Genius',
};

interface CoverTarget {
  mbid: string | null;
  group_mbid: string | null;
  spotify_id: string | null;
  title: string;
  artist: string | null;
}

async function coverTarget(releaseId: string): Promise<CoverTarget | null> {
  return env.DB.prepare(
    `SELECT x.mbid, g.mbid AS group_mbid, coalesce(x.spotify_id, CASE WHEN k.release_id = x.id THEN g.spotify_id END) AS spotify_id, g.title,
            (SELECT coalesce(c.credited_as, a.name) FROM artist_credit c JOIN artist a ON a.id = c.artist_id
             WHERE c.entity_type = 'release_group' AND c.entity_id = g.id AND c.role = 'primary' ORDER BY c.position LIMIT 1) AS artist
     FROM release x JOIN release_group g ON g.id = x.release_group_id
     LEFT JOIN v_release_group_canonical k ON k.release_group_id = g.id
     WHERE x.id = ?`,
  )
    .bind(releaseId)
    .first<CoverTarget>();
}

/** Deezer's album cover at a size, from its search: the same artist and title. */
async function deezerCover(artist: string, title: string): Promise<((size: number) => string) | null> {
  const res = await fetch(`https://api.deezer.com/search/album?${new URLSearchParams({ q: `artist:"${artist}" album:"${title}"`, limit: '5' })}`).catch(() => null);
  if (!res?.ok) return null;
  const { data } = (await res.json()) as { data?: { title: string; cover_xl?: string; artist?: { name: string } }[] };
  const fold = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const hit = data?.find((d) => d.cover_xl && fold(d.title) === fold(title) && fold(d.artist?.name ?? '') === fold(artist));
  if (!hit?.cover_xl) return null;
  const xl = hit.cover_xl;
  return (size: number) => xl.replace(/\/\d+x\d+-/, `/${size}x${size}-`);
}

/** Cover Art Archive's front for a release, or for its album: the address if there is one. */
async function archiveFront(path: string): Promise<string | null> {
  const url = `https://coverartarchive.org/${path}/front-250`;
  const res = await fetch(url, { method: 'HEAD', redirect: 'manual' }).catch(() => null);
  return res && (res.status === 307 || res.status === 302 || res.ok) ? url : null;
}

/** Each source's cover for this edition, asked all at once; those with none left out. */
export async function coverOptions(releaseId: string): Promise<CoverOption[]> {
  const t = await coverTarget(releaseId);
  if (!t) return [];
  const owner = await ownerId();
  const spotifyOn = Boolean(t.spotify_id && owner && (await connection(owner)));
  const asks: Promise<CoverOption | null>[] = [
    (async () => {
      const own = t.mbid ? await archiveFront(`release/${t.mbid}`) : null;
      const any = own ?? (t.group_mbid ? await archiveFront(`release-group/${t.group_mbid}`) : null);
      return any ? { source: 'cover art archive', preview: any } : null;
    })(),
    (async () => {
      const template = t.artist ? await itunesCover(t.artist, t.title).catch(() => null) : null;
      return template ? { source: 'itunes', preview: template(300) } : null;
    })(),
    (async () => {
      if (!spotifyOn) return null;
      const album = await fetchSpotifyAlbum(spotifyFor(owner!, { patient: false }), t.spotify_id!).catch(() => null);
      const image = album?.images.find((i) => (i.width ?? 0) >= 250) ?? album?.images[0];
      return image ? { source: 'spotify', preview: image.url } : null;
    })(),
    (async () => {
      const template = t.artist ? await deezerCover(t.artist, t.title).catch(() => null) : null;
      return template ? { source: 'deezer', preview: template(250) } : null;
    })(),
    (async () => {
      const url = await geniusCover(releaseId).catch(() => null);
      return url ? { source: 'genius', preview: url } : null;
    })(),
  ];
  return (await Promise.all(asks)).filter((o): o is CoverOption => o !== null);
}

/**
 * Stores the cover from one source as the edition's own, in place of none
 * or a stand-in (or the one it has, if asked again). True when stored.
 */
export async function storeCoverFrom(releaseId: string, source: CoverOptionSource): Promise<boolean> {
  const t = await coverTarget(releaseId);
  if (!t) return false;
  const had = await env.DB.prepare(`SELECT art_key FROM release WHERE id = ?`).bind(releaseId).first<string | null>('art_key');
  // Each store sets art_key only where there is none; the old one comes back if this fails.
  if (had) await env.DB.prepare(`UPDATE release SET art_key = NULL WHERE id = ?`).bind(releaseId).run();
  let stored = false;
  try {
    if (source === 'cover art archive' && t.mbid && t.group_mbid) {
      stored = Boolean(await storeCoverArt({ releaseId, releaseMbid: t.mbid, releaseGroupMbid: t.group_mbid }));
    } else if (source === 'cover art archive' && t.group_mbid) {
      const url = await archiveFront(`release-group/${t.group_mbid}`);
      stored = Boolean(url && (await storeFromTemplate(releaseId, (size) => url.replace(/front-250$/, `front-${size}`))));
    } else if (source === 'itunes' && t.artist) {
      const template = await itunesCover(t.artist, t.title);
      stored = Boolean(template && (await storeFromTemplate(releaseId, template)));
    } else if (source === 'deezer' && t.artist) {
      const template = await deezerCover(t.artist, t.title);
      stored = Boolean(template && (await storeFromTemplate(releaseId, template)));
    } else if (source === 'spotify' && t.spotify_id) {
      const owner = await ownerId();
      if (owner && (await connection(owner))) {
        await storeSpotifyArt(releaseId, await fetchSpotifyAlbum(spotifyFor(owner), t.spotify_id));
        stored = Boolean(await env.DB.prepare(`SELECT art_key FROM release WHERE id = ?`).bind(releaseId).first<string | null>('art_key'));
      }
    } else if (source === 'genius') {
      const url = await geniusCover(releaseId);
      if (url) {
        // Resized when Images can; else the one picture at each size.
        stored = await storeCoverFromImage(releaseId, url).then(
          () => true,
          () => storeFromTemplate(releaseId, () => url),
        );
      }
    }
  } catch (error) {
    console.warn('Chosen cover could not be stored', releaseId, source, error);
    stored = false;
  }
  if (!stored && had) await env.DB.prepare(`UPDATE release SET art_key = ? WHERE id = ? AND art_key IS NULL`).bind(had, releaseId).run();
  return stored;
}
