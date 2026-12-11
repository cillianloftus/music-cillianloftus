/**
 * No clean editions, anywhere (11 Dec, Cillian: "There should be no clean
 * versions of albums or tracks even in the database"). Imports never pick
 * one (chooseRelease, planFromMusicBrainz), and the ones already here are
 * swapped for the edition as released: removed where the album has
 * another, and where it has none, the explicit edition is imported first
 * and the clean one removed on the next pass. Songs on a removed edition
 * fold into their explicit twins, ratings and plays moving across
 * (removeEdition, merge.ts).
 */

import { env } from 'cloudflare:workers';
import { removeEdition } from './editions';
import { enqueue, PRIORITY } from './jobs/queue';
import { browseReleases } from './musicbrainz/client';
import type { MbReleaseSummary } from './musicbrainz/types';

/** A release's disambiguation that marks it clean: "clean", "clean lyrics", "Mastered for iTunes; clean", "edited". */
export function isCleanNote(note: string | null | undefined): boolean {
  return Boolean(note && /\b(clean|edited|censored)\b/i.test(note));
}

/**
 * A title that marks a clean edition or track: "(Clean)", "[Edited]",
 * "(Album Version Edited)", "(Clean Version)". Not "So Fresh, So Clean",
 * "Deep Cleaning" or "(Clean Bandit remix)".
 */
export function isCleanTitle(title: string): boolean {
  return /[([][^()[\]]*?\b(clean|edited|censored)(?: version| lyrics| edit)?\s*[)\]]/i.test(title);
}

export function isCleanRelease(release: { title: string; disambiguation?: string | null; note?: string | null }): boolean {
  return isCleanNote(release.disambiguation ?? release.note) || isCleanTitle(release.title);
}

/** Of an album's releases on MusicBrainz, those not clean. */
export function notClean(releases: MbReleaseSummary[]): MbReleaseSummary[] {
  return releases.filter((r) => !isCleanRelease(r));
}

export interface CleanReport {
  /** Clean editions removed (their album had another). */
  removed: number;
  /** Songs folded into their explicit twins. */
  folded: number;
  /** Albums whose explicit edition was queued to import; their clean one goes next pass. */
  queued: number;
  /** Albums with only a clean edition anywhere MusicBrainz knows (titles). */
  stuck: string[];
  /** Albums not reached this pass (time ran out). */
  left: number;
}

interface CleanRow {
  release_id: string;
  album_id: string;
  album: string;
  album_mbid: string | null;
  others: number;
}

/**
 * One pass over every clean edition here. Albums with another edition lose
 * the clean one now; albums with only a clean one get their explicit
 * edition queued (once: a waiting job is not queued again).
 */
export async function removeCleanEditions(opts: { budgetMs?: number } = {}): Promise<CleanReport> {
  const started = Date.now();
  const budget = opts.budgetMs ?? 25_000;
  const { results } = await env.DB.prepare(
    `SELECT r.id AS release_id, r.title, r.note, g.id AS album_id, g.title AS album, g.mbid AS album_mbid,
            (SELECT count(*) FROM release o WHERE o.release_group_id = g.id AND o.id <> r.id) AS others
     FROM release r JOIN release_group g ON g.id = r.release_group_id
     WHERE r.note LIKE '%clean%' OR r.note LIKE '%edited%' OR r.note LIKE '%censored%'
        OR r.title LIKE '%clean%' OR r.title LIKE '%edited%' OR r.title LIKE '%censored%'`,
  ).all<CleanRow & { title: string; note: string | null }>();
  // Albums with another edition first: those need no MusicBrainz call.
  const clean = results.filter((r) => isCleanRelease(r)).sort((a, b) => b.others - a.others);
  const report: CleanReport = { removed: 0, folded: 0, queued: 0, stuck: [], left: 0 };

  // Which releases of each album are clean, so the edition kept is never another clean one.
  const cleanIds = new Set(clean.map((r) => r.release_id));

  for (const [i, row] of clean.entries()) {
    if (Date.now() - started > budget) {
      report.left = clean.length - i;
      break;
    }
    const { results: editions } = await env.DB.prepare(
      `SELECT id, date FROM release WHERE release_group_id = ? ORDER BY date IS NULL, date, id`,
    )
      .bind(row.album_id)
      .all<{ id: string; date: string | null }>();
    const kept = editions.filter((e) => !cleanIds.has(e.id));
    if (kept.length) {
      // The explicit edition becomes the standard where the clean one was.
      const standard = await env.DB.prepare(`SELECT release_id FROM v_release_group_canonical WHERE release_group_id = ?`)
        .bind(row.album_id)
        .first<string>('release_id');
      if (standard === row.release_id || cleanIds.has(standard ?? '')) {
        await env.DB.prepare(`UPDATE release_group SET preferred_release_id = ? WHERE id = ?`).bind(kept[0]!.id, row.album_id).run();
      }
      const { folded } = await removeEdition(row.album_id, row.release_id);
      report.removed += 1;
      report.folded += folded;
      continue;
    }
    // Only clean here: the explicit edition comes in first.
    if (!row.album_mbid) {
      report.stuck.push(row.album);
      continue;
    }
    // Its explicit edition already on the way: nothing to ask MusicBrainz.
    const label = `${row.album} (explicit)`;
    const onTheWay = await env.DB.prepare(
      `SELECT 1 FROM job WHERE kind = 'import_release' AND status IN ('queued', 'running') AND json_extract(payload_json, '$.label') = ? LIMIT 1`,
    )
      .bind(label)
      .first();
    if (onTheWay) continue;
    const explicit = notClean(await browseReleases(row.album_mbid)).filter((r) => r.status === 'Official' || !r.status);
    const pick = explicit.sort((a, b) => (a.date ?? '9999').localeCompare(b.date ?? '9999') || a.id.localeCompare(b.id))[0];
    if (!pick) {
      report.stuck.push(row.album);
      continue;
    }
    const waiting = await env.DB.prepare(
      `SELECT 1 FROM job WHERE kind = 'import_release' AND status IN ('queued', 'running') AND payload_json LIKE ? LIMIT 1`,
    )
      .bind(`%${pick.id}%`)
      .first();
    if (!waiting) {
      await enqueue('import_release', { source: 'musicbrainz', target: { entity: 'release', mbid: pick.id }, label }, PRIORITY.bulk);
      report.queued += 1;
    }
  }
  return report;
}
