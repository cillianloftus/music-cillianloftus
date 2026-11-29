/**
 * A release's pictures besides its front cover (migration 0084): the back,
 * booklet pages, the disc, the tray. The front stays release.art_key. Taken
 * from the Cover Art Archive, which keeps them for many physical pressings,
 * or added by hand; stored as the front is, one version per picture, so
 * CoverArt and /art/release serve them alike.
 */

import { env } from 'cloudflare:workers';
import { ART_SIZES, artKeyFor, type ArtSize } from './import/coverart';

export const IMAGE_KINDS = ['back', 'booklet', 'medium', 'tray', 'spine', 'other'] as const;
export type ImageKind = (typeof IMAGE_KINDS)[number];

export const KIND_LABELS: Record<ImageKind, string> = {
  back: 'Back',
  booklet: 'Booklet',
  medium: 'Disc',
  tray: 'Tray',
  spine: 'Spine',
  other: 'Other',
};

/** Shown in this order: the back first, then the booklet, the disc, the rest. */
const KIND_ORDER: Record<ImageKind, number> = { back: 0, booklet: 1, medium: 2, tray: 3, spine: 4, other: 5 };

export interface ReleaseImage {
  id: string;
  release_id: string;
  kind: ImageKind;
  art_key: string;
  comment: string | null;
  source: 'coverartarchive' | 'manual';
}

/** A release's pictures besides the front, back first. */
export async function releaseImages(releaseId: string): Promise<ReleaseImage[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, release_id, kind, art_key, comment, source FROM release_image WHERE release_id = ? ORDER BY position, created_at`,
  )
    .bind(releaseId)
    .all<ReleaseImage>();
  return results.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
}

/** The archive's types for an image, as one of ours; null for what is not worth showing (a sticker, an obi, a raw scan). */
export function kindOf(types: string[]): ImageKind | null {
  const has = (t: string) => types.some((x) => x.toLowerCase() === t);
  if (has('front')) return null;
  if (has('back')) return 'back';
  if (has('booklet') || has('liner')) return 'booklet';
  if (has('medium')) return 'medium';
  if (has('tray')) return 'tray';
  if (has('spine')) return 'spine';
  if (has('raw/unedited') || has('watermark') || has('sticker') || has('obi') || has('poster') || has('track')) return null;
  return types.length ? 'other' : null;
}

interface ArchiveImage {
  id: number | string;
  types: string[];
  front: boolean;
  comment?: string;
  image: string;
  thumbnails: Partial<Record<'250' | '500' | '1200' | 'small' | 'large', string>>;
}

/** At most this many pictures a release: a forty-page booklet is not a cover. */
const MAX_IMAGES = 12;

async function fetchBytes(url: string | undefined): Promise<ArrayBuffer | null> {
  if (!url) return null;
  const response = await fetch(url.replace(/^http:/, 'https:'), { redirect: 'follow' });
  return response.ok ? response.arrayBuffer() : null;
}

/**
 * Stores the archive's pictures of a release other than its front, any not
 * stored already. Returns how many it added. Nothing on the archive (most
 * digital releases): none, quietly.
 */
export async function storeArchiveImages(releaseId: string, releaseMbid: string): Promise<number> {
  const response = await fetch(`https://coverartarchive.org/release/${releaseMbid}`, { redirect: 'follow' });
  if (response.status === 404) return 0;
  if (!response.ok) throw new Error(`Cover Art Archive returned ${response.status} for release ${releaseMbid}`);
  const listing = (await response.json()) as { images?: ArchiveImage[] };
  const { results: held } = await env.DB.prepare(`SELECT caa_id FROM release_image WHERE release_id = ? AND caa_id IS NOT NULL`)
    .bind(releaseId)
    .all<{ caa_id: string }>();
  const have = new Set(held.map((h) => h.caa_id));
  const wanted = (listing.images ?? [])
    .map((image, position) => ({ image, position, kind: kindOf(image.types ?? []) }))
    .filter((w): w is { image: ArchiveImage; position: number; kind: ImageKind } => w.kind !== null && !w.image.front)
    .slice(0, MAX_IMAGES);
  let added = 0;
  for (const { image, position, kind } of wanted) {
    const caaId = String(image.id);
    if (have.has(caaId)) continue;
    const sizes: [ArtSize, ArrayBuffer][] = [];
    for (const size of ART_SIZES) {
      const bytes = await fetchBytes(image.thumbnails[String(size) as '250' | '500' | '1200'] ?? (size === 250 ? image.thumbnails.small : size === 500 ? image.thumbnails.large : undefined));
      if (bytes) sizes.push([size, bytes]);
    }
    if (sizes.length === 0) continue;
    // Keys are made by the millisecond: two pictures stored in one cannot share one.
    const key = artKeyFor(releaseId, Date.now() + added);
    const fallback = sizes.at(-1)![1];
    await Promise.all(
      ART_SIZES.map((size) =>
        env.ASSET_STORE.put(`${key}/${size}.jpg`, sizes.find(([s]) => s === size)?.[1] ?? fallback, { httpMetadata: { contentType: 'image/jpeg' } }),
      ),
    );
    await env.DB.prepare(
      `INSERT INTO release_image (id, release_id, kind, art_key, position, source, caa_id, comment)
       VALUES (?, ?, ?, ?, ?, 'coverartarchive', ?, ?) ON CONFLICT (release_id, caa_id) DO NOTHING`,
    )
      .bind(crypto.randomUUID(), releaseId, kind, key, position, caaId, image.comment?.slice(0, 200) || null)
      .run();
    added += 1;
  }
  return added;
}

/** A picture added by hand, its sizes already stored under key. */
export async function addManualImage(releaseId: string, kind: ImageKind, key: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO release_image (id, release_id, kind, art_key, position, source)
     VALUES (?, ?, ?, ?, (SELECT coalesce(max(position), -1) + 1 FROM release_image WHERE release_id = ?2), 'manual')`,
  )
    .bind(crypto.randomUUID(), releaseId, kind, key)
    .run();
}

/** Removes one picture; its stored sizes go too. */
export async function removeImage(imageId: string, releaseId: string): Promise<void> {
  const row = await env.DB.prepare(`SELECT art_key FROM release_image WHERE id = ? AND release_id = ?`).bind(imageId, releaseId).first<{ art_key: string }>();
  if (!row) return;
  await env.DB.prepare(`DELETE FROM release_image WHERE id = ?`).bind(imageId).run();
  const { objects } = await env.ASSET_STORE.list({ prefix: `${row.art_key}/` });
  if (objects.length) await env.ASSET_STORE.delete(objects.map((o) => o.key));
}

/**
 * The look for pictures already-held releases never had: physical editions
 * only (CD, vinyl, cassette: 2,942 of 13,290 on 28 Nov), as a digital
 * release's archive entry is its front alone. On from where the last round
 * stopped (app_setting), for as long as the budget allows; new imports are
 * looked at as they land (runner.ts). Answers left 1 while any are, 0 once
 * none are, so the fill endpoint can be called until done.
 */
export async function lookForImages({ budgetMs = 25_000 }: { budgetMs?: number } = {}): Promise<{ looked: number; added: number; left: number }> {
  const deadline = Date.now() + budgetMs;
  let cursor = (await env.DB.prepare(`SELECT value FROM app_setting WHERE key = 'release_images_cursor'`).first<string>('value')) ?? '';
  const physical = `mbid IS NOT NULL AND format IS NOT NULL AND format NOT LIKE '%Digital%'`;
  let looked = 0;
  let added = 0;
  while (Date.now() < deadline) {
    const next = await env.DB.prepare(`SELECT id, mbid FROM release WHERE ${physical} AND id > ? ORDER BY id LIMIT 1`)
      .bind(cursor)
      .first<{ id: string; mbid: string }>();
    if (!next) break;
    added += await storeArchiveImages(next.id, next.mbid).catch((error) => {
      console.warn('Release pictures failed', next.id, error);
      return 0;
    });
    looked += 1;
    cursor = next.id;
  }
  await env.DB.prepare(`INSERT INTO app_setting (key, value) VALUES ('release_images_cursor', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`)
    .bind(cursor)
    .run();
  // Whether any are left, not how many: the count scanned 5,200 rows a call (2.3 million on 28 Nov's fill).
  const more = await env.DB.prepare(`SELECT 1 AS n FROM release WHERE ${physical} AND id > ? LIMIT 1`).bind(cursor).first<number>('n');
  return { looked, added, left: more ? 1 : 0 };
}
