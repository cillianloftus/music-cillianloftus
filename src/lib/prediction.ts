/**
 * Predicted scores from the library: the model (predict.ts) trained on his
 * rated songs (trackFacts, kept while scores stand) and the genre tree,
 * and what an unrated song has, read for many songs at once.
 */

import { env } from 'cloudflare:workers';
import { trackFacts, type TrackFact } from './discover';
import { accuracy, creditFeatures, predict, train, type Features, type GenreTree, type Known, type Model } from './predict';

export async function genreTree(): Promise<GenreTree> {
  const { results } = await env.DB.prepare(
    `SELECT id, parent_id FROM genre WHERE parent_id IS NOT NULL
     UNION ALL SELECT genre_id, parent_id FROM genre_extra_parent`,
  ).all<{ id: string; parent_id: string }>();
  const tree: GenreTree = new Map();
  for (const r of results) tree.set(r.id, [...(tree.get(r.id) ?? []), r.parent_id]);
  return tree;
}

export function knownFrom(f: TrackFact): Known {
  return {
    id: f.id,
    score: f.score,
    ...creditFeatures(f.credits),
    album: f.albumId,
    genres: f.genres.map((g) => g.id),
    released: f.released,
    albumType: f.albumType,
    plays: f.plays,
    listeners: f.listeners,
    lengthMs: f.lengthMs,
    explicit: f.explicit,
  };
}

export interface PredictionModel {
  model: Model;
  known: Known[];
  tree: GenreTree;
}

export async function predictionModel(userId: string, facts?: TrackFact[]): Promise<PredictionModel> {
  const [all, tree] = await Promise.all([facts ? Promise.resolve(facts) : trackFacts(userId), genreTree()]);
  const known = all.map(knownFrom);
  return { model: train(known, tree), known, tree };
}

export const modelAccuracy = (m: PredictionModel) => (m.known.length >= 20 ? accuracy(m.known, m.tree) : null);

interface Row {
  id: string;
  album_id: string | null;
  album_type: string | null;
  released: string | null;
  length_ms: number | null;
  explicit: number | null;
  listener_count: number | null;
  credits: string | null;
  genres: string | null;
  plays: number;
}

/** What the model reads for each song, 400 at a time. */
export async function featuresFor(userId: string, ids: string[]): Promise<Map<string, Features>> {
  const out = new Map<string, Features>();
  for (let i = 0; i < ids.length; i += 400) {
    const { results } = await env.DB.prepare(
      `SELECT r.id, r.album_id, g.type AS album_type,
              coalesce(g.first_release_date, r.first_release_date) AS released,
              r.length_ms, r.explicit, r.listener_count,
              (SELECT json_group_array(json_object('id', c.artist_id, 'role', c.role))
               FROM artist_credit c WHERE c.entity_type = 'recording' AND c.entity_id = r.id) AS credits,
              (SELECT json_group_array(DISTINCT gt.genre_id) FROM genre_tag gt
               WHERE (gt.entity_type = 'recording' AND gt.entity_id = r.id)
                  OR (gt.entity_type = 'release_group' AND gt.entity_id = r.album_id)) AS genres,
              (SELECT count(*) FROM play p WHERE p.recording_id = r.id AND p.user_id = ?2 AND p.counted = 1) AS plays
       -- The album one song at a time, as songFacts does: the view filtered
       -- by a list is built whole.
       FROM (SELECT r.*, (SELECT ra.release_group_id FROM v_recording_album ra WHERE ra.recording_id = r.id LIMIT 1) AS album_id
             FROM json_each(?1) j JOIN recording r ON r.id = j.value) r
       LEFT JOIN release_group g ON g.id = r.album_id`,
    )
      .bind(JSON.stringify(ids.slice(i, i + 400)), userId)
      .all<Row>();
    for (const r of results) {
      out.set(r.id, {
        ...creditFeatures(JSON.parse(r.credits ?? '[]') as { id: string; role: string }[]),
        album: r.album_id,
        genres: JSON.parse(r.genres ?? '[]') as string[],
        released: r.released,
        albumType: r.album_type,
        plays: r.plays,
        listeners: r.listener_count,
        lengthMs: r.length_ms,
        explicit: r.explicit == null ? null : Boolean(r.explicit),
      });
    }
  }
  return out;
}

/** Predicted scores for songs not rated; rated ones are left out. */
export async function predictedScores(userId: string, ids: string[], m?: PredictionModel): Promise<Map<string, number>> {
  const model = m ?? (await predictionModel(userId));
  const rated = new Set(model.known.map((k) => k.id));
  const wanted = ids.filter((id) => !rated.has(id));
  if (!wanted.length) return new Map();
  const features = await featuresFor(userId, wanted);
  return new Map([...features].map(([id, f]) => [id, predict(model.model, f).score]));
}
