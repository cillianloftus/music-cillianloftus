/**
 * An album's Type and Mood from what is known of it elsewhere (migration
 * 0090): its MusicBrainz tags ("concept album", "melancholic") and what
 * Wikidata says it is an instance of ("concept album", "double album").
 * Only names that mean a Type or a Mood are taken, matched to the
 * vocabulary here (a few spellings mapped: "melancholy" is melancholic).
 * Added to an album, never replacing: what was set by hand stays, and a
 * name taken off by hand (album_descriptor_removed) is not put back.
 *
 * On import (runner.ts), on refresh, and a nightly look over the library,
 * rated albums first.
 */

import { env } from 'cloudflare:workers';
import { ownerId } from './auth/user';
import { albumScores } from './album-scores';
import type { Facet } from './descriptors';
import { getReleaseGroup } from './musicbrainz/client';
import type { MbReleaseGroup } from './musicbrainz/types';

/** Spellings and near-names sources use, as the name here and its list. */
const ALIASES: Record<string, [string, Facet]> = {
  concept: ['concept album', 'type'],
  conceptual: ['concept album', 'type'],
  'concept-album': ['concept album', 'type'],
  'double album': ['double album', 'type'],
  'triple album': ['triple album', 'type'],
  'visual album': ['visual album', 'type'],
  'rock opera': ['rock opera', 'type'],
  'debut album': ['debut', 'type'],
  'posthumous album': ['posthumous', 'type'],
  'collaborative album': ['collaborative', 'type'],
  'collaboration album': ['collaborative', 'type'],
  'christmas album': ['christmas', 'type'],
  'holiday album': ['christmas', 'type'],
  storytelling: ['storytelling', 'type'],
  autobiographical: ['autobiographical', 'type'],
  political: ['political', 'type'],
  conscious: ['conscious', 'type'],
  orchestral: ['orchestral', 'type'],
  'sample-based': ['sample-heavy', 'type'],
  melancholy: ['melancholic', 'mood'],
  melancholic: ['melancholic', 'mood'],
  sad: ['sad', 'mood'],
  dark: ['dark', 'mood'],
  atmospheric: ['atmospheric', 'mood'],
  dreamy: ['dreamy', 'mood'],
  nostalgic: ['nostalgic', 'mood'],
  nostalgia: ['nostalgic', 'mood'],
  introspective: ['introspective', 'mood'],
  bittersweet: ['bittersweet', 'mood'],
  romantic: ['romantic', 'mood'],
  sensual: ['sensual', 'mood'],
  energetic: ['energetic', 'mood'],
  aggressive: ['aggressive', 'mood'],
  angry: ['angry', 'mood'],
  uplifting: ['uplifting', 'mood'],
  hopeful: ['hopeful', 'mood'],
  happy: ['joyful', 'mood'],
  joyful: ['joyful', 'mood'],
  calm: ['calm', 'mood'],
  chill: ['calm', 'mood'],
  relaxing: ['calm', 'mood'],
  epic: ['epic', 'mood'],
  anthemic: ['anthemic', 'mood'],
  playful: ['playful', 'mood'],
  humorous: ['humorous', 'mood'],
  funny: ['humorous', 'mood'],
  spiritual: ['spiritual', 'mood'],
  existential: ['existential', 'mood'],
  nocturnal: ['nocturnal', 'mood'],
  night: ['nocturnal', 'mood'],
  'late night': ['nocturnal', 'mood'],
  summer: ['summer', 'mood'],
  winter: ['winter', 'mood'],
  party: ['party', 'mood'],
  heartbreak: ['heartbreak', 'mood'],
  breakup: ['heartbreak', 'mood'],
  'break-up': ['heartbreak', 'mood'],
  tense: ['tense', 'mood'],
  triumphant: ['triumphant', 'mood'],
  cold: ['cold', 'mood'],
  warm: ['warm', 'mood'],
};

const key = (s: string) => s.toLowerCase().replace(/[_]/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * The Type and Mood names a list of tags or labels means, by the
 * vocabulary here and the aliases above. A tag that is also one of the
 * album's genres is a genre, not a type ("experimental"). Pure.
 */
export function namesFrom(labels: string[], vocabulary: Map<string, Facet>, genres: Set<string> = new Set()): [string, Facet][] {
  const out = new Map<string, Facet>();
  for (const raw of labels) {
    const k = key(raw);
    if (!k || genres.has(k)) continue;
    const alias = ALIASES[k];
    if (alias) out.set(alias[0], alias[1]);
    else if (vocabulary.has(k)) out.set(k, vocabulary.get(k)!);
  }
  return [...out.entries()];
}

/** The English labels of what a Wikidata item is an instance of, or the form it takes (P31, P7937). */
async function wikidataKinds(qid: string, fetcher: typeof fetch = fetch): Promise<string[]> {
  const headers = { 'User-Agent': 'music.cillianloftus.com', Accept: 'application/json' };
  const entity = (await (await fetcher(`https://www.wikidata.org/wiki/Special:EntityData/${qid}.json`, { headers, signal: AbortSignal.timeout(15_000) })).json()) as {
    entities?: Record<string, { claims?: Record<string, { mainsnak?: { datavalue?: { value?: { id?: string } } } }[]> }>;
  };
  const claims = Object.values(entity.entities ?? {})[0]?.claims ?? {};
  const ids = [...(claims.P31 ?? []), ...(claims.P7937 ?? [])].map((c) => c.mainsnak?.datavalue?.value?.id).filter((id): id is string => Boolean(id));
  if (!ids.length) return [];
  const labels = (await (
    await fetcher(`https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${ids.slice(0, 40).join('|')}&props=labels&languages=en&format=json`, { headers, signal: AbortSignal.timeout(15_000) })
  ).json()) as { entities?: Record<string, { labels?: { en?: { value: string } } }> };
  return Object.values(labels.entities ?? {})
    .map((e) => e.labels?.en?.value)
    .filter((l): l is string => Boolean(l));
}

/**
 * Looks at one album's sources and adds the Type and Mood names they give,
 * none already there or taken off by hand. Answers how many were added.
 */
export async function fillAlbumDescriptors(albumId: string, deps: { group?: (mbid: string) => Promise<MbReleaseGroup>; fetcher?: typeof fetch } = {}): Promise<number> {
  const db = env.DB;
  const album = await db.prepare(`SELECT mbid FROM release_group WHERE id = ?`).bind(albumId).first<{ mbid: string | null }>();
  const found: [string, Facet, 'musicbrainz' | 'wikidata'][] = [];
  if (album?.mbid) {
    const { results } = await db.prepare(`SELECT name, facet FROM descriptor`).all<{ name: string; facet: Facet }>();
    const vocabulary = new Map(results.map((r) => [key(r.name), r.facet]));
    const group = await (deps.group ?? getReleaseGroup)(album.mbid);
    const genres = new Set((group.genres ?? []).map((g) => key(g.name)));
    for (const [name, facet] of namesFrom((group.tags ?? []).map((t) => t.name), vocabulary, genres)) found.push([name, facet, 'musicbrainz']);
    const qid = (group.relations ?? []).map((r) => /wikidata\.org\/wiki\/(Q\d+)/.exec(r.url?.resource ?? '')?.[1]).find(Boolean);
    if (qid) {
      const kinds = await wikidataKinds(qid, deps.fetcher).catch(() => []);
      for (const [name, facet] of namesFrom(kinds, vocabulary)) found.push([name, facet, 'wikidata']);
    }
  }
  const statements = [
    db.prepare(
      `INSERT INTO album_descriptor_check (release_group_id, checked_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT (release_group_id) DO UPDATE SET checked_at = excluded.checked_at`,
    ).bind(albumId),
  ];
  if (!found.length) {
    await db.batch(statements);
    return 0;
  }
  const before = (await db.prepare(`SELECT count(*) AS n FROM album_descriptor WHERE release_group_id = ?`).bind(albumId).first<number>('n')) ?? 0;
  const rows = JSON.stringify(found.map(([name, facet, source]) => ({ name, facet, source, id: crypto.randomUUID() })));
  statements.push(
    // A name new to the vocabulary joins the list it was found as.
    db.prepare(`INSERT INTO descriptor (id, name, facet) SELECT j.value ->> '$.id', j.value ->> '$.name', j.value ->> '$.facet' FROM json_each(?1) j WHERE true ON CONFLICT (name) DO NOTHING`).bind(rows),
    db.prepare(
      `INSERT OR IGNORE INTO album_descriptor (release_group_id, descriptor_id, source)
       SELECT ?2, d.id, j.value ->> '$.source' FROM json_each(?1) j JOIN descriptor d ON d.name = j.value ->> '$.name'
       WHERE NOT EXISTS (SELECT 1 FROM album_descriptor_removed x WHERE x.release_group_id = ?2 AND x.descriptor_id = d.id)`,
    ).bind(rows, albumId),
  );
  await db.batch(statements);
  const after = (await db.prepare(`SELECT count(*) AS n FROM album_descriptor WHERE release_group_id = ?`).bind(albumId).first<number>('n')) ?? 0;
  return after - before;
}

/**
 * The look over albums already here: those with a MusicBrainz id not looked
 * at yet, rated ones first, for as long as the budget allows. MusicBrainz
 * answers once a second, so a night covers a few dozen.
 */
export async function fillDescriptorsLibrary({ budgetMs = 50_000 }: { budgetMs?: number } = {}): Promise<{ looked: number; added: number; left: number }> {
  const deadline = Date.now() + budgetMs;
  const { results } = await env.DB.prepare(
    `SELECT g.id FROM release_group g WHERE g.mbid IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM album_descriptor_check c WHERE c.release_group_id = g.id)`,
  ).all<{ id: string }>();
  const owner = await ownerId();
  const scores = owner ? await albumScores(owner) : {};
  const order = results.map((r) => r.id).sort((a, b) => (scores[b]?.rated ?? 0) - (scores[a]?.rated ?? 0));
  let looked = 0;
  let added = 0;
  for (const id of order) {
    if (Date.now() > deadline) break;
    added += await fillAlbumDescriptors(id).catch((error) => {
      console.warn('Type and Mood fill failed', id, error);
      return 0;
    });
    looked += 1;
  }
  return { looked, added, left: order.length - looked };
}
