/**
 * An album's tracks as one editable sheet (Edit album → Tracks,
 * TrackGrid.astro): every edition's songs once each, the standard
 * edition's first in its order, then those only on other editions, each
 * with what can be changed in place: its title, its kind, its own genres,
 * and who wrote and produced it. Changes arrive in batches as they are made
 * (a cell at a time, or one action across ticked rows) and are saved
 * together, the album's genres worked out once after.
 */

import { env } from 'cloudflare:workers';
import { z } from 'zod';
import { batchCredit, editTrackTitle } from './credits';
import { EditError, editTrackGenres } from './edits';
import { deriveAlbumGenres } from './genres';
import { MAX_GENRES } from './genre-list';
import type { TrackKind } from './scoring';
import { isKind, setKind } from './track-kinds';

export interface SheetTrack {
  id: string;
  title: string;
  disc: number;
  position: number;
  /** On the standard edition; otherwise the editions it is on. */
  standard: boolean;
  editions: string[];
  kind: TrackKind;
  /** Genres set by hand on the track; empty, it takes the album's. */
  genres: string[];
  writers: string[];
  producers: string[];
  lengthMs: number | null;
}

export interface Sheet {
  tracks: SheetTrack[];
  /** What a track with no genres of its own takes: the album's, as shown. */
  albumGenres: string[];
  /** Every genre name here, for suggestions. */
  genreNames: string[];
  discs: number;
}

const parse = (json: string | null): string[] => {
  try {
    return ((JSON.parse(json ?? '[]') as (string | null)[]) ?? []).filter((x): x is string => Boolean(x));
  } catch {
    return [];
  }
};

/** The sheet for an album: one read for the tracks, one for what they share. */
export async function albumSheet(albumId: string): Promise<Sheet> {
  const [tracks, albumGenres, names] = await env.DB.batch([
    env.DB.prepare(
      `WITH std AS (SELECT release_id FROM v_release_group_canonical WHERE release_group_id = ?1),
       placed AS (
         SELECT t.recording_id AS id, t.disc, t.position, x.id AS release_id, x.title AS edition,
                (x.id = (SELECT release_id FROM std)) AS standard,
                row_number() OVER (PARTITION BY t.recording_id ORDER BY (x.id = (SELECT release_id FROM std)) DESC, x.date, t.disc, t.position) AS n
         FROM release x JOIN track t ON t.release_id = x.id
         WHERE x.release_group_id = ?1
       )
       SELECT p.id, r.title, p.disc, p.position, p.standard, r.length_ms,
              (SELECT json_group_array(DISTINCT x2.title) FROM track t2 JOIN release x2 ON x2.id = t2.release_id
               WHERE t2.recording_id = p.id AND x2.release_group_id = ?1) AS editions,
              coalesce((SELECT kind FROM recording_kind k WHERE k.recording_id = p.id), 'song') AS kind,
              (SELECT json_group_array(g.name) FROM genre_tag gt JOIN genre g ON g.id = gt.genre_id
               WHERE gt.entity_type = 'recording' AND gt.entity_id = p.id AND gt.source = 'manual') AS genres,
              (SELECT json_group_array(coalesce(c.credited_as, a.name)) FROM artist_credit c JOIN artist a ON a.id = c.artist_id
               WHERE c.entity_type = 'recording' AND c.entity_id = p.id AND c.role IN ('writer', 'composer', 'lyricist')) AS writers,
              (SELECT json_group_array(coalesce(c.credited_as, a.name)) FROM artist_credit c JOIN artist a ON a.id = c.artist_id
               WHERE c.entity_type = 'recording' AND c.entity_id = p.id AND c.role IN ('producer', 'co_producer')) AS producers
       FROM placed p JOIN recording r ON r.id = p.id
       WHERE p.n = 1
       ORDER BY p.standard DESC, p.disc, p.position`,
    ).bind(albumId),
    env.DB.prepare(
      `SELECT g.name FROM v_release_group_genre v JOIN genre g ON g.id = v.genre_id WHERE v.release_group_id = ? ORDER BY v.weight DESC, g.name`,
    ).bind(albumId),
    env.DB.prepare(`SELECT name FROM genre ORDER BY name`),
  ]);
  const rows = tracks!.results as {
    id: string;
    title: string;
    disc: number;
    position: number;
    standard: number;
    length_ms: number | null;
    editions: string;
    kind: TrackKind;
    genres: string | null;
    writers: string | null;
    producers: string | null;
  }[];
  const out: SheetTrack[] = rows.map((r) => ({
    id: r.id,
    title: r.title,
    disc: r.disc,
    position: r.position,
    standard: Boolean(r.standard),
    editions: parse(r.editions),
    kind: r.kind,
    genres: [...new Set(parse(r.genres))].sort(),
    writers: [...new Set(parse(r.writers))],
    producers: [...new Set(parse(r.producers))],
    lengthMs: r.length_ms,
  }));
  return {
    tracks: out,
    albumGenres: (albumGenres!.results as { name: string }[]).map((g) => g.name),
    genreNames: (names!.results as { name: string }[]).map((g) => g.name),
    discs: new Set(out.filter((t) => t.standard).map((t) => t.disc)).size,
  };
}

export const sheetChanges = z.object({
  /** Cell edits, in the order made; the last for a track and field wins. */
  changes: z
    .array(
      z.discriminatedUnion('field', [
        z.object({ track: z.string().max(64), field: z.literal('title'), value: z.string().max(300) }),
        z.object({ track: z.string().max(64), field: z.literal('kind'), value: z.string().max(20) }),
        z.object({ track: z.string().max(64), field: z.literal('genres'), value: z.array(z.string().max(80)).max(MAX_GENRES) }),
      ]),
    )
    .max(500)
    .default([]),
  /** A credit added to or taken from many tracks at once. */
  credit: z
    .object({ role: z.string().max(40), who: z.string().trim().min(1).max(200), mode: z.enum(['add', 'remove']), tracks: z.array(z.string().max(64)).min(1).max(500) })
    .optional(),
});
export type SheetChanges = z.infer<typeof sheetChanges>;

/**
 * Saves a batch of sheet changes for tracks on this album (any other track
 * is refused), and answers with those tracks as they now stand.
 */
export async function saveSheet(userId: string, albumId: string, input: SheetChanges): Promise<{ tracks: SheetTrack[]; albumGenres: string[]; credited?: number }> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT t.recording_id AS id FROM release x JOIN track t ON t.release_id = x.id WHERE x.release_group_id = ?`,
  )
    .bind(albumId)
    .all<{ id: string }>();
  const onAlbum = new Set(results.map((r) => r.id));
  const touched = new Set<string>();
  // The last change to each track's field is the one that counts.
  const latest = new Map<string, SheetChanges['changes'][number]>();
  for (const change of input.changes) {
    if (!onAlbum.has(change.track)) throw new EditError('That track is not on this album.');
    latest.set(`${change.track} ${change.field}`, change);
  }
  const genresChanged: string[] = [];
  for (const change of latest.values()) {
    touched.add(change.track);
    if (change.field === 'title') await editTrackTitle(userId, change.track, change.value);
    else if (change.field === 'kind') {
      if (!isKind(change.value)) throw new EditError('A track is a song, an interlude or a skit.');
      await setKind(change.track, change.value);
    } else {
      await editTrackGenres(change.track, change.value.join(', '));
      genresChanged.push(change.track);
    }
  }
  let credited: number | undefined;
  if (input.credit) {
    const tracks = input.credit.tracks.filter((t) => onAlbum.has(t));
    credited = await batchCredit(userId, albumId, { recordingIds: tracks, role: input.credit.role, name: input.credit.who, mode: input.credit.mode });
    for (const t of tracks) touched.add(t);
  }
  // Albums take their genres from their songs: once, after the whole batch.
  // Every album the songs are on (a single too), not only this one.
  if (genresChanged.length) await deriveAlbumGenres(undefined, { recordings: genresChanged });
  const sheet = await albumSheet(albumId);
  return { tracks: sheet.tracks.filter((t) => touched.has(t.id)), albumGenres: sheet.albumGenres, credited };
}
