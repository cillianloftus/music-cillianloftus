/** Record labels (migration 0055): one label and the albums released on it. */

import { env } from 'cloudflare:workers';
import { releaseGroupsByIds, type ReleaseGroupSummary } from './catalogue';
import { mean, sd, type TrackFact } from './discover';

export interface LabelDetail {
  id: string;
  mbid: string | null;
  name: string;
  disambiguation: string | null;
  type: string | null;
  label_code: number | null;
}

export function labelDetail(id: string): Promise<LabelDetail | null> {
  return env.DB.prepare(`SELECT id, mbid, name, disambiguation, type, label_code FROM label WHERE id = ?`).bind(id).first<LabelDetail>();
}

/** Albums with any edition on the label, newest first; not-official ones left out, as elsewhere. */
export async function labelAlbums(labelId: string, viewerId: string | null): Promise<ReleaseGroupSummary[]> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT x.release_group_id AS id
     FROM release_label rl JOIN release x ON x.id = rl.release_id
     JOIN release_group g ON g.id = x.release_group_id
     WHERE rl.label_id = ? AND NOT (g.official = 0 AND g.keep_unofficial = 0)`,
  )
    .bind(labelId)
    .all<{ id: string }>();
  const albums = await releaseGroupsByIds(
    results.map((r) => r.id),
    viewerId,
  );
  return albums.sort((a, b) => (b.first_release_date ?? '').localeCompare(a.first_release_date ?? ''));
}

/** What a label's songs in the library come to (labelSummary). */
export interface LabelSummary {
  songs: { id: string; title: string; score: number; albumId: string | null; albumTitle: string | null; artist: string }[];
  median: number;
  /** Your whole library's average, for comparison. */
  libraryAverage: number;
  best: { id: string; title: string; score: number; level: number };
  worst: { id: string; title: string; score: number; level: number };
  steadiness: 'steady' | 'typical' | 'uneven';
  /** Its artists by songs rated, then average. */
  artists: { id: string; name: string; songs: number; average: number }[];
  /** Its genres by songs, two songs or more. */
  genres: { id: string; name: string; songs: number }[];
  plays: number;
}

/**
 * A label's rated songs (from the kept facts, so no further reads), against
 * the whole library's: how they sit, the artists and genres they come from.
 * Null with fewer than three rated. Pure.
 */
export function labelSummary(albumIds: Set<string>, all: TrackFact[]): LabelSummary | null {
  const facts = all.filter((f) => f.albumId && albumIds.has(f.albumId));
  if (facts.length < 3) return null;
  const sorted = [...facts].sort((a, b) => b.score - a.score);
  const scores = sorted.map((f) => f.score);
  const ordered = [...scores].reverse();
  const half = ordered.length / 2;
  const median = ordered.length % 2 ? ordered[Math.floor(half)]! : (ordered[half - 1]! + ordered[half]!) / 2;
  const level = (score: number) => scores.filter((s) => s === score).length - 1;
  const top = sorted[0]!;
  const bottom = sorted.at(-1)!;
  const spread = sd(scores);
  const usual = sd(all.map((f) => f.score));

  const artists = new Map<string, { id: string; name: string; scores: number[] }>();
  const genres = new Map<string, { id: string; name: string; songs: number }>();
  for (const f of facts) {
    for (const c of f.credits.filter((c) => c.role === 'primary')) {
      const a = artists.get(c.id) ?? { id: c.id, name: c.name, scores: [] };
      a.scores.push(f.score);
      artists.set(c.id, a);
    }
    for (const g of f.genres) {
      const n = genres.get(g.id) ?? { id: g.id, name: g.name, songs: 0 };
      n.songs++;
      genres.set(g.id, n);
    }
  }

  return {
    songs: sorted.map((f) => ({
      id: f.id,
      title: f.title,
      score: f.score,
      albumId: f.albumId,
      albumTitle: f.albumTitle,
      artist: f.credits.filter((c) => c.role === 'primary').map((c) => c.name).join(', '),
    })),
    median,
    libraryAverage: mean(all.map((f) => f.score)),
    best: { id: top.id, title: top.title, score: top.score, level: level(top.score) },
    worst: { id: bottom.id, title: bottom.title, score: bottom.score, level: level(bottom.score) },
    steadiness: !usual || scores.length < 4 ? 'typical' : spread < usual * 0.7 ? 'steady' : spread > usual * 1.3 ? 'uneven' : 'typical',
    artists: [...artists.values()]
      .map((a) => ({ id: a.id, name: a.name, songs: a.scores.length, average: mean(a.scores) }))
      .sort((a, b) => b.songs - a.songs || b.average - a.average),
    genres: [...genres.values()].filter((g) => g.songs >= 2).sort((a, b) => b.songs - a.songs || a.name.localeCompare(b.name)),
    plays: facts.reduce((sum, f) => sum + f.plays, 0),
  };
}
