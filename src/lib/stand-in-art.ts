/**
 * A cover for what has none (11 Dec, Cillian: demos with nothing to
 * upload). A demo takes the cover of the song it became (the released
 * version, through the work they share); anything else, or a demo with no
 * released version here, takes the artist's picture. Stored as the
 * edition's own cover under a stand-in version (art/release/<id>/sv<time>
 * from a version, sa<time> from the artist),
 * which pages show faded (CoverArt) and which any real cover found later
 * simply replaces: every check for "no cover" counts a stand-in as none.
 */

import { env } from 'cloudflare:workers';
import { ART_SIZES } from './import/coverart';

/** SQL: a release's art is a stand-in. */
export const STAND_IN_GLOB = 'art/release/*/s[av]*';
const FROM_ARTIST_GLOB = 'art/release/*/sa*';

export function isStandInKey(key: string | null | undefined): boolean {
  return Boolean(key && /^art\/release\/[^/]+\/s[av][0-9a-z]+$/i.test(key));
}

/** SQL for "this release has no real cover", for an alias. */
export const noRealCover = (alias: string) => `(${alias}.art_key IS NULL OR ${alias}.art_key GLOB '${STAND_IN_GLOB}')`;

export function standInKeyFor(releaseId: string, from: 'version' | 'artist', now = Date.now()): string {
  return `art/release/${releaseId}/${from === 'version' ? 'sv' : 'sa'}${now.toString(36)}`;
}

interface Bare {
  release_id: string;
  album_id: string;
  art_key: string | null;
  demo: number;
  artist_id: string | null;
}

/** The released version's cover, for a demo: the earliest other release of a song it shares a work with. */
async function versionCover(row: Bare): Promise<string | null> {
  return env.DB.prepare(
    `SELECT x.art_key FROM track t
     JOIN recording mine ON mine.id = t.recording_id AND mine.work_id IS NOT NULL
     JOIN recording o ON o.work_id = mine.work_id AND o.id <> mine.id
     JOIN track ot ON ot.recording_id = o.id
     JOIN release x ON x.id = ot.release_id
     WHERE t.release_id = ?1 AND x.release_group_id <> ?2 AND x.art_key IS NOT NULL AND x.art_key NOT GLOB '${STAND_IN_GLOB}'
       AND NOT EXISTS (SELECT 1 FROM album_demo d WHERE d.release_group_id = x.release_group_id)
     ORDER BY t.disc, t.position, x.date IS NULL, x.date LIMIT 1`,
  )
    .bind(row.release_id, row.album_id)
    .first<string>('art_key');
}

/** Copies a stored cover's sizes to a new key. False when it has none. */
async function copyCover(from: string, to: string): Promise<boolean> {
  const bodies = await Promise.all(ART_SIZES.map((s) => env.ASSET_STORE.get(`${from}/${s}.jpg`).then((o) => o?.arrayBuffer() ?? null)));
  if (!bodies.some(Boolean)) return false;
  // A size missing at the source takes the nearest there is.
  const any = bodies.find(Boolean)!;
  await Promise.all(ART_SIZES.map((s, i) => env.ASSET_STORE.put(`${to}/${s}.jpg`, bodies[i] ?? any, { httpMetadata: { contentType: 'image/jpeg' } })));
  return true;
}

/** The artist's first picture made into cover sizes: square from the centre, or as it is when resizing is not to be had. */
async function artistCover(artistId: string, to: string): Promise<boolean> {
  const picture = await env.DB.prepare(`SELECT key FROM artist_image WHERE artist_id = ? AND hidden = 0 ORDER BY position, key LIMIT 1`)
    .bind(artistId)
    .first<string>('key');
  if (!picture) return false;
  const original = await env.ASSET_STORE.get(picture);
  if (!original) return false;
  const bytes = await original.arrayBuffer();
  const made = await Promise.all(
    ART_SIZES.map(async (size) => {
      const out = await env.IMAGES.input(new Response(bytes).body!)
        .transform({ width: size, height: size, fit: 'cover', gravity: 'center' })
        .output({ format: 'image/jpeg', quality: 86 });
      return new Response(out.image()).arrayBuffer();
    }),
  ).catch(() => null);
  // Unresized, the picture is shown cropped square by the page (object-fit).
  await Promise.all(ART_SIZES.map((s, i) => env.ASSET_STORE.put(`${to}/${s}.jpg`, made?.[i] ?? bytes, { httpMetadata: { contentType: 'image/jpeg' } })));
  return true;
}

export interface StandInReport {
  fromVersion: number;
  fromArtist: number;
  /** Nothing to stand in (no released version, no artist picture). */
  none: number;
  left: number;
}

/**
 * Stand-ins for albums whose standard edition has no cover. Demos are done
 * again when they have an artist picture and a released version has since
 * arrived (the better stand-in).
 */
export async function fillStandInArt(opts: { budgetMs?: number; albumIds?: string[] } = {}): Promise<StandInReport> {
  const started = Date.now();
  const budget = opts.budgetMs ?? 25_000;
  const only = opts.albumIds ? `AND g.id IN (SELECT value FROM json_each(?1))` : '';
  const { results } = await env.DB.prepare(
    `SELECT c.release_id, g.id AS album_id, r.art_key,
            EXISTS (SELECT 1 FROM album_demo d WHERE d.release_group_id = g.id) AS demo,
            (SELECT a.artist_id FROM artist_credit a WHERE a.entity_type = 'release_group' AND a.entity_id = g.id AND a.role = 'primary'
             ORDER BY a.position LIMIT 1) AS artist_id
     FROM release_group g JOIN v_release_group_canonical c ON c.release_group_id = g.id JOIN release r ON r.id = c.release_id
     WHERE (r.art_key IS NULL
            -- A demo on its artist's picture, in case its released version has come since.
            OR (r.art_key GLOB '${FROM_ARTIST_GLOB}' AND EXISTS (SELECT 1 FROM album_demo d WHERE d.release_group_id = g.id))) ${only}
     -- Demos, then the newest: the night's budget ran out on the same old
     -- backlog every time, and new albums (the Bellion demos, 13 Dec) waited for ever.
     ORDER BY demo DESC, g.created_at DESC`,
  )
    .bind(...(opts.albumIds ? [JSON.stringify(opts.albumIds)] : []))
    .all<Bare>();
  const report: StandInReport = { fromVersion: 0, fromArtist: 0, none: 0, left: 0 };
  for (const [i, row] of results.entries()) {
    if (Date.now() - started > budget) {
      report.left = results.length - i;
      break;
    }
    const had = row.art_key;
    const version = row.demo ? await versionCover(row) : null;
    // Already on the artist's picture with no version to take: as it is.
    if (had && !version) continue;
    const now = Date.now();
    let key: string | null = null;
    if (version && (await copyCover(version, standInKeyFor(row.release_id, 'version', now)))) key = standInKeyFor(row.release_id, 'version', now);
    else if (row.artist_id && (await artistCover(row.artist_id, standInKeyFor(row.release_id, 'artist', now)))) key = standInKeyFor(row.release_id, 'artist', now);
    if (!key) {
      report.none += 1;
      continue;
    }
    const made = key.includes('/sv') ? 'version' : 'artist';
    // Only over nothing, or over the stand-in it replaces: a real cover found meanwhile stays.
    await env.DB.prepare(`UPDATE release SET art_key = ? WHERE id = ? AND art_key IS ?`).bind(key, row.release_id, had).run();
    if (made === 'version') report.fromVersion += 1;
    else report.fromArtist += 1;
  }
  return report;
}
