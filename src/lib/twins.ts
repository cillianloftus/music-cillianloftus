/**
 * Twins: two records of one recording. A single's copy of a song and its
 * album's are often separate MusicBrainz recordings (the next ISRC along,
 * the same length to a tenth of a second), so a rating on one never showed
 * on the other ("Overnight" on Logic's single, rated on Bobby Tarantino II).
 * Linked as versions of one song (one work), the duplicate check never
 * asked about them. Same work, same title, lengths within 2 s, and not
 * judged different: they are merged, keeping whichever holds more
 * (merge.ts, survivor), so ratings, plays and pins are on one song.
 *
 * After each import, for its own songs; and through the rest of the
 * library a batch at a time on the cron (10,700 pairs on 15 Nov). Once a
 * pass of the library finds none, it is not looked through again for a day
 * (twins_clear_at): each look reads every recording (188,000 rows), and
 * imports merge their own twins as they land.
 */

/** How long a library found free of twins is left before it is looked through again. */
const CLEAR_FOR_MS = 24 * 60 * 60 * 1000;

import { env } from 'cloudflare:workers';
import { mergeRecordings, survivor } from './merge';

/** Lengths this close are one recording's. */
const SAME_LENGTH_MS = 2000;

const TWINS = `
  FROM recording a
  JOIN recording b ON b.work_id = a.work_id AND b.id <> a.id AND lower(b.title) = lower(a.title)
   AND abs(a.length_ms - b.length_ms) <= ${SAME_LENGTH_MS}
  WHERE a.work_id IS NOT NULL AND a.length_ms IS NOT NULL AND b.length_ms IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM confirmed_distinct d WHERE d.entity_type = 'recording'
                    AND d.id_a = min(a.id, b.id) AND d.id_b = max(a.id, b.id))`;

/** Twin pairs of the given songs (an import's). */
export async function findTwins(of: string[], limit = 200): Promise<[string, string][]> {
  const { results } = await env.DB.prepare(`SELECT a.id AS a, b.id AS b ${TWINS} AND a.id IN (SELECT value FROM json_each(?1)) LIMIT ?2`)
    .bind(JSON.stringify(of), limit)
    .all<{ a: string; b: string }>();
  return results.map((r) => [r.a, r.b]);
}

/**
 * Twin pairs anywhere, the next batch after a place in the recording
 * table (its rowid), and where that batch ends. The scan walks the table in
 * rowid order and stops once it has the batch, so a pass of the library
 * reads the table once, however many batches it takes. Each batch read it
 * all (245,000 rows), and merging 6,000 pairs read 8 million (12 Dec).
 * `end` is null when the scan reached the end of the table.
 */
export async function nextTwins(after = 0, limit = 200): Promise<{ pairs: [string, string][]; end: number | null }> {
  const { results } = await env.DB.prepare(
    `SELECT a.rowid AS at, a.id AS a, b.id AS b ${TWINS} AND a.id < b.id AND a.rowid > ?1 ORDER BY a.rowid LIMIT ?2`,
  )
    .bind(after, limit)
    .all<{ at: number; a: string; b: string }>();
  return { pairs: results.map((r) => [r.a, r.b]), end: results.length < limit ? null : results.at(-1)!.at };
}

/** Merges pairs, each song once (a merged-away song cannot be merged again), until the time is spent. How many. */
async function mergePairs(pairs: [string, string][], stop: number): Promise<number> {
  const gone = new Set<string>();
  let merged = 0;
  for (const [a, b] of pairs) {
    if (Date.now() >= stop) break;
    if (gone.has(a) || gone.has(b)) continue;
    try {
      const [keep, lose] = await survivor('recording', a, b);
      await mergeRecordings(keep, lose);
      gone.add(lose);
      merged++;
    } catch (error) {
      console.warn('Twin merge failed', a, b, error);
    }
  }
  return merged;
}

const setSetting = (key: string, value: string) =>
  env.DB.prepare(`INSERT INTO app_setting (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(key, value).run();

/**
 * Merges twins until none are left or the time is spent: of some songs
 * when given (straight after their import), else the library's. Returns
 * how many were merged. One run at a time (a lease in app_setting), so two
 * cron ticks never merge the same pair.
 *
 * The library's pass goes on from tick to tick where it stopped
 * (twins_cursor: the rowid reached, and how many it has merged). A pass
 * that merged nothing leaves the library clear for a day; one that merged
 * some goes round again, for twins its merges made. A pair that will not
 * merge counts for nothing, so it never keeps the pass going round.
 */
export async function mergeTwins({ budgetMs, of = null }: { budgetMs: number; of?: string[] | null }): Promise<number> {
  const stop = Date.now() + budgetMs;
  if (of) {
    let merged = 0;
    while (Date.now() < stop) {
      const pairs = await findTwins(of);
      const progress = pairs.length ? await mergePairs(pairs, stop) : 0;
      merged += progress;
      if (progress === 0) break;
    }
    return merged;
  }

  const clear = await env.DB.prepare(`SELECT value FROM app_setting WHERE key = 'twins_clear_at'`).first<{ value: string }>();
  if (clear && Date.now() - Date.parse(clear.value) < CLEAR_FOR_MS) return 0;
  if (!(await takeLease(budgetMs + 30_000))) return 0;
  const cursor = (await env.DB.prepare(`SELECT value FROM app_setting WHERE key = 'twins_cursor'`).first<string>('value')) ?? '';
  let [at = 0, passMerged = 0] = cursor.split(':').map((n) => Number(n) || 0);
  let merged = 0;
  try {
    while (Date.now() < stop) {
      const { pairs, end } = await nextTwins(at);
      const progress = await mergePairs(pairs, stop);
      merged += progress;
      passMerged += progress;
      if (Date.now() >= stop && progress < pairs.length) break; // Out of time mid-batch: this batch again next tick.
      if (end !== null) {
        at = end;
        continue;
      }
      // The end of the table: clear for a day if the pass merged nothing, else round again.
      if (passMerged === 0) await setSetting('twins_clear_at', new Date().toISOString());
      at = 0;
      if (passMerged === 0) break;
      passMerged = 0;
    }
  } finally {
    await setSetting('twins_cursor', `${at}:${passMerged}`);
    await env.DB.prepare(`UPDATE app_setting SET value = '' WHERE key = 'twins_lease'`).run();
  }
  return merged;
}

async function takeLease(forMs: number): Promise<boolean> {
  const now = new Date().toISOString();
  const result = await env.DB.prepare(
    `INSERT INTO app_setting (key, value) VALUES ('twins_lease', ?1)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE app_setting.value < ?2`,
  )
    .bind(new Date(Date.now() + forMs).toISOString(), now)
    .run();
  return (result.meta.changes ?? 0) > 0;
}
