/**
 * Today's cover: Wikimedia Commons' Picture of the Day, a photograph people
 * chose, freely licensed, not made by a machine. Only photographs: a file
 * that is not a JPEG, or whose description sounds like words on a picture
 * (a map, a sign, a poster), or that is far from square, is passed over
 * for the day before. Kept in R2 under the day's date, and yesterday's is
 * deleted: like the playlist, it lasts a day.
 */

import { env } from 'cloudflare:workers';
import { decode, encode } from 'jpeg-js';
import { isSmallJpeg } from './spotify/push';

export interface TodayCover {
  /** R2 key, `today/<date>.jpg`. */
  key: string;
  /** What it shows, a sentence or so. */
  about: string;
  artist: string;
  license: string;
  page: string;
}

export interface FeedImage {
  title: string;
  thumbnail: { source: string; width: number; height: number };
  image: { source: string; width: number; height: number };
  file_page: string;
  artist?: { text?: string };
  license?: { type?: string };
  description?: { text?: string };
}

/** Pictures that are mostly words, or drawn rather than seen. */
const WORDY =
  /\b(maps?|diagrams?|charts?|graphs?|posters?|signs?|signage|logos?|flags?|inscriptions?|texts?|letters?|manuscripts?|pages?|stamps?|coins?|banknotes?|coat of arms|plans?|engravings?|lithographs?|newspapers?|cartoons?|comics?|screenshots?|typography|calligraphy|title page|label)\b/i;

/** Whether the day's picture will do as a cover. */
export function suitable(image: FeedImage): boolean {
  if (!/\.jpe?g$/i.test(image.title)) return false;
  const { width, height } = image.image;
  if (!width || !height || width / height > 2 || height / width > 2) return false;
  return !WORDY.test(`${image.title} ${image.description?.text ?? ''}`);
}

/** The first sentence of the description, short enough for a caption. */
export function caption(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const first = flat.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? flat;
  return first.length <= 140 ? first : `${first.slice(0, 139).replace(/\s+\S*$/, '')}…`;
}

/**
 * The middle square of a JPEG, as a JPEG: Spotify keeps a cover's shape,
 * so a wide picture would sit there letterboxed. Pure JS (jpeg-js): the
 * image service's free allowance is spent, and a 960px picture takes a
 * fraction of a second.
 */
export function squareJpeg(bytes: Uint8Array, quality = 86): Uint8Array {
  const { width, height, data } = decode(bytes, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 256 });
  const side = Math.min(width, height);
  const x0 = Math.floor((width - side) / 2);
  const y0 = Math.floor((height - side) / 2);
  const out = new Uint8Array(side * side * 4);
  for (let y = 0; y < side; y++) {
    const from = ((y + y0) * width + x0) * 4;
    out.set(data.subarray(from, from + side * 4), y * side * 4);
  }
  // jpeg-js hands its result to Buffer.from, which a Worker lacks: lent a
  // stand-in for this one synchronous call.
  const g = globalThis as { Buffer?: unknown };
  const had = 'Buffer' in g;
  if (!had) g.Buffer = { from: (a: ArrayLike<number>) => Uint8Array.from(a) };
  try {
    return new Uint8Array(encode({ width: side, height: side, data: out }, quality).data);
  } finally {
    if (!had) delete g.Buffer;
  }
}

const AGENT = 'music-site/1.0 (personal playlist cover)';

async function feed(date: string): Promise<FeedImage | null> {
  const response = await fetch(`https://api.wikimedia.org/feed/v1/wikipedia/en/featured/${date.replaceAll('-', '/')}`, { headers: { 'User-Agent': AGENT } });
  if (!response.ok) return null;
  return ((await response.json()) as { image?: FeedImage }).image ?? null;
}

/** The thumbnail at a width Wikimedia serves, as a JPEG small enough for Spotify. */
async function thumbnail(image: FeedImage): Promise<Uint8Array | null> {
  const src = image.thumbnail.source.split('?')[0]!;
  const match = src.match(/\/(\d+)px-[^/]+$/);
  const widths = match ? [match[1]!, '500'] : [];
  for (const w of widths) {
    const url = src.replace(/\/\d+px-([^/]+)$/, `/${w}px-$1`);
    const response = await fetch(url, { headers: { 'User-Agent': AGENT } });
    if (!response.ok) continue;
    const fetched = new Uint8Array(await response.arrayBuffer());
    let bytes: Uint8Array;
    try {
      bytes = squareJpeg(fetched);
    } catch {
      continue;
    }
    if (isSmallJpeg(bytes)) return bytes;
  }
  return null;
}

/**
 * The day's cover, fetched and kept, or the one kept already. Looks back up
 * to a week for a picture that will do. Never throws: no cover is fine.
 */
export async function todayCover(date: string, kept: TodayCover | null | undefined): Promise<TodayCover | null> {
  if (kept?.key === `today/${date}.jpg`) return kept;
  try {
    for (let back = 0; back < 7; back++) {
      const day = new Date(Date.parse(`${date}T12:00:00Z`) - back * 86_400_000).toISOString().slice(0, 10);
      const image = await feed(day);
      if (!image || !suitable(image)) continue;
      const bytes = await thumbnail(image);
      if (!bytes) continue;
      const key = `today/${date}.jpg`;
      await env.ASSET_STORE.put(key, bytes, { httpMetadata: { contentType: 'image/jpeg' } });
      if (kept?.key && kept.key !== key) await env.ASSET_STORE.delete(kept.key).catch(() => undefined);
      return {
        key,
        about: caption(image.description?.text ?? image.title.replace(/^File:|\.jpe?g$/gi, '')),
        artist: image.artist?.text?.replace(/\s+/g, ' ').trim() || 'Unknown',
        license: image.license?.type ?? 'free licence',
        page: image.file_page,
      };
    }
  } catch (error) {
    console.warn('Today cover failed', error);
  }
  return kept ?? null;
}

/** Puts the cover on the Spotify playlist. Never throws. */
export async function uploadTodayCover(spotify: { putJpeg(path: string, base64: string): Promise<void> }, playlistId: string, cover: TodayCover | null): Promise<boolean> {
  if (!cover) return false;
  try {
    const object = await env.ASSET_STORE.get(cover.key);
    if (!object) return false;
    const bytes = new Uint8Array(await object.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    await spotify.putJpeg(`/playlists/${playlistId}/images`, btoa(binary));
    return true;
  } catch (error) {
    console.warn('Today cover upload failed', error);
    return false;
  }
}
