/**
 * The review queue's work done without Cillian (12 Dec):
 *
 * - fillReviewEvidence: the songs and albums waiting in the queue that
 *   have a Spotify link but no ISRC or barcode get them from Spotify
 *   (MusicBrainz imports bring theirs already), so more pairs come out
 *   sure. Only empty fields are filled; a miss is remembered a month.
 * - answerSureOvernight: the pairs whose comparison is sure
 *   (review-compare.ts) are answered with their suggestion, a page at a
 *   time, going round the queue night by night; what was done is kept
 *   for the Review page to show.
 */

import { env } from 'cloudflare:workers';
import { ownerId } from './auth/user';
import { inheritForNewSongs } from './inherited';
import { compareAll, suggestedIntent } from './review-compare';
import { dismiss, linkWork, same, type Anomaly } from './review';
import { connection, spotifyFor } from './spotify/client';

const MISSED_KEY = 'review-evidence:missed';
const MISSED_TTL = 30 * 24 * 3600;
const PAIR_KINDS = ['near_duplicate_release_group', 'near_duplicate_recording', 'version_of_recording', 'duplicate_artist_name'];

/** An ISRC as stored: twelve characters, no hyphens, upper case; anything else is none. */
export function cleanIsrc(raw: string | null | undefined): string | null {
  const isrc = raw?.replace(/-/g, '').toUpperCase() ?? null;
  return isrc && /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc) ? isrc : null;
}

/** A barcode as stored: 8 to 14 digits. */
export function cleanBarcode(raw: string | null | undefined): string | null {
  const code = raw?.replace(/\D/g, '') ?? '';
  return code.length >= 8 && code.length <= 14 ? code : null;
}

export async function fillReviewEvidence({ budgetMs = 30_000 } = {}): Promise<{ isrcs: number; barcodes: number; asked: number; note?: string }> {
  const owner = await ownerId();
  if (!owner || !(await connection(owner))) return { isrcs: 0, barcodes: 0, asked: 0, note: 'Spotify not connected' };
  const spotify = spotifyFor(owner, { patient: false });
  const started = Date.now();
  const missed = new Set<string>(JSON.parse((await env.CACHE.get(MISSED_KEY)) ?? '[]') as string[]);

  const songs = (
    await env.DB.prepare(
      `SELECT r.id, r.spotify_id FROM anomaly a JOIN recording r ON r.id = a.entity_a
       WHERE a.status = 'open' AND a.kind IN ('near_duplicate_recording', 'version_of_recording') AND r.isrc IS NULL AND r.spotify_id IS NOT NULL
       UNION
       SELECT r.id, r.spotify_id FROM anomaly a JOIN recording r ON r.id = a.entity_b
       WHERE a.status = 'open' AND a.kind IN ('near_duplicate_recording', 'version_of_recording') AND r.isrc IS NULL AND r.spotify_id IS NOT NULL`,
    ).all<{ id: string; spotify_id: string }>()
  ).results.filter((r) => !missed.has(r.id));

  // An album's Spotify link belongs to its one edition when it has only one.
  const editions = (
    await env.DB.prepare(
      `WITH g AS (
         SELECT entity_a AS id FROM anomaly WHERE status = 'open' AND kind = 'near_duplicate_release_group'
         UNION SELECT entity_b FROM anomaly WHERE status = 'open' AND kind = 'near_duplicate_release_group')
       SELECT x.id, coalesce(x.spotify_id, CASE WHEN (SELECT count(*) FROM release y WHERE y.release_group_id = rg.id) = 1 THEN rg.spotify_id END) AS spotify_id
       FROM g JOIN release_group rg ON rg.id = g.id JOIN release x ON x.release_group_id = rg.id
       WHERE x.barcode IS NULL`,
    ).all<{ id: string; spotify_id: string | null }>()
  ).results.filter((r) => r.spotify_id && !missed.has(r.id));

  let isrcs = 0;
  let barcodes = 0;
  let asked = 0;
  for (const song of songs) {
    if (Date.now() - started > budgetMs) break;
    asked++;
    const track = await spotify.get<{ external_ids?: { isrc?: string } }>(`/tracks/${song.spotify_id}`).catch(() => null);
    const isrc = cleanIsrc(track?.external_ids?.isrc);
    if (!isrc) {
      missed.add(song.id);
      continue;
    }
    const done = await env.DB.prepare(`UPDATE recording SET isrc = ? WHERE id = ? AND isrc IS NULL`).bind(isrc, song.id).run();
    isrcs += done.meta.changes ?? 0;
  }
  for (const edition of editions) {
    if (Date.now() - started > budgetMs) break;
    asked++;
    const album = await spotify.get<{ external_ids?: { upc?: string; ean?: string } }>(`/albums/${edition.spotify_id}`).catch(() => null);
    const code = cleanBarcode(album?.external_ids?.upc ?? album?.external_ids?.ean);
    if (!code) {
      missed.add(edition.id);
      continue;
    }
    const done = await env.DB.prepare(`UPDATE release SET barcode = ? WHERE id = ? AND barcode IS NULL`).bind(code, edition.id).run();
    barcodes += done.meta.changes ?? 0;
  }
  await env.CACHE.put(MISSED_KEY, JSON.stringify([...missed].slice(-8000)), { expirationTtl: MISSED_TTL });
  return { isrcs, barcodes, asked };
}

// ---------------------------------------------------------------------------

export const OVERNIGHT_KEY = 'review:overnight';
const CURSOR_KEY = 'review:overnight-cursor';

export interface Overnight {
  at: string;
  scanned: number;
  answered: { title: string; intent: string; kind: string }[];
  failed: number;
}

/** Applies one answer, as the review page's button would. */
async function apply(id: string, intent: string, linked: string[]): Promise<void> {
  if (intent === 'same') await same(id);
  else if (intent === 'same_identical') await same(id, 'identical');
  else if (intent === 'link_work') await linkWork(id, { linked });
  else if (intent === 'dismiss') await dismiss(id);
  else throw new Error(`No overnight answer for ${intent}`);
}

export async function answerSureOvernight({ limit = 250, scan = 400, budgetMs = 90_000, dryRun = false } = {}): Promise<Overnight> {
  const started = Date.now();
  let cursor = (await env.CACHE.get(CURSOR_KEY)) ?? '';
  let wrapped = false;
  const out: Overnight = { at: new Date().toISOString(), scanned: 0, answered: [], failed: 0 };
  // Versions linked tonight borrow their scores in one rebuild at the end, not one each.
  const linked: string[] = [];
  while (out.scanned < scan && out.answered.length < limit && Date.now() - started < budgetMs) {
    const page = (
      await env.DB.prepare(
        `SELECT id, kind, entity_type, entity_a, entity_b, detected_at, status, resolution, skipped_at FROM anomaly
         WHERE status = 'open' AND entity_b IS NOT NULL AND kind IN (${PAIR_KINDS.map(() => '?').join(', ')}) AND id > ?
         ORDER BY id LIMIT 25`,
      )
        .bind(...PAIR_KINDS, cursor)
        .all<Anomaly>()
    ).results;
    if (page.length === 0) {
      if (wrapped || cursor === '') break;
      cursor = '';
      wrapped = true;
      continue;
    }
    cursor = page.at(-1)!.id;
    out.scanned += page.length;
    const compared = await compareAll(page);
    for (const a of page) {
      const c = compared.get(a.id);
      const intent = c?.sure ? suggestedIntent(a.kind, c.verdict) : null;
      if (!c || !intent) continue;
      // An earlier answer this run may have merged one side away.
      const still = await env.DB.prepare(`SELECT 1 AS open FROM anomaly WHERE id = ? AND status = 'open'`).bind(a.id).first();
      if (!still) continue;
      try {
        if (!dryRun) await apply(a.id, intent, linked);
        out.answered.push({ title: c.a.title, intent, kind: a.kind });
      } catch (error) {
        out.failed++;
        console.warn('Overnight answer failed', a.id, intent, error);
      }
      if (out.answered.length >= limit) break;
    }
  }
  if (dryRun) return out;
  await inheritForNewSongs([...new Set(linked)]).catch((error) => console.warn('Borrowed scores after overnight links failed', error));
  await env.CACHE.put(CURSOR_KEY, cursor);
  if (out.answered.length || out.failed) await env.CACHE.put(OVERNIGHT_KEY, JSON.stringify(out), { expirationTtl: 7 * 24 * 3600 });
  return out;
}
