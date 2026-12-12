/**
 * More about a collective than its songs (11 Dec, Cillian, of Glory Sound
 * Prep and the RattPack): its years and how its songs stand, who else
 * keeps turning up, and the albums they are on (what each member brings:
 * members.ts). Read from the songs collective.ts finds, so it follows the group's
 * members and dates the same way.
 */

import { env } from 'cloudflare:workers';
import { collectiveKey, collectiveSongIds } from './collective';
import { rankedArtistTracks, releaseGroupsByIds, trackPlaces, type ReleaseGroupSummary } from './catalogue';
import { byLibrary } from './library-cache';
import { roleLabel } from './format';

export interface CollectiveRegular {
  id: string;
  name: string;
  /** On how many of the songs. */
  songs: number;
  /** What they did most often. */
  role: string;
}

export interface CollectiveAbout {
  /** The group's own years when set, else from its first song to its last. */
  from: number | null;
  to: number | null;
  /** Whether `to` is the group's end (false: it is still going, or only the last song's year). */
  ended: boolean;
  songs: number;
  rated: number;
  average: number | null;
  plays: number;
  regulars: CollectiveRegular[];
  albums: ReleaseGroupSummary[];
  /** The songs together, and what keys them (members and years): for readings over them, such as genres. */
  songIds: string[];
  key: string;
}

/**
 * Credits read as one: a member who wrote words and music is a writer, one
 * who produced some songs and co-produced others a producer.
 */
export const SAME_AS: Record<string, string> = {
  composer: 'writer',
  lyricist: 'writer',
  additional_writer: 'writer',
  primary: 'artist',
  co_producer: 'producer',
  additional_producer: 'producer',
  // One instrument however the credit names it: Drums, not also "Drums (drum set)".
  drums_drum_set: 'drums',
  additional_drums: 'drums',
  bass_guitar: 'bass',
  electric_bass_guitar: 'bass',
  electric_bass: 'bass',
  acoustic_bass: 'bass',
  additional_bass: 'bass',
  electric_guitar: 'guitar',
  acoustic_guitar: 'guitar',
  lead_guitar: 'guitar',
  rhythm_guitar: 'guitar',
  additional_guitar: 'guitar',
  keyboard: 'keyboards',
  additional_keyboards: 'keyboards',
  grand_piano: 'piano',
  upright_piano: 'piano',
  additional_piano: 'piano',
  vocal: 'lead_vocals',
  vocalist: 'lead_vocals',
};

/** "lead_vocals" as "Lead vocals"; the common roles by their own labels. */
export function roleName(role: string): string {
  if (role === 'artist') return 'Artist';
  const plain = role.replace(/_/g, ' ');
  return roleLabel(role, 1, plain.charAt(0).toUpperCase() + plain.slice(1));
}

/**
 * How much a role says about someone's part in a song, most first: the
 * artist, featured, writing, production, performing, then engineering;
 * within a family, the role's place in it (lead vocals before tambourine).
 */
const FAMILY_ORDER = ['artist', 'writing', 'production', 'performance', 'engineering'];
export interface RoleRank { family: string | null; position: number | null }
export function importance(role: string, rank: RoleRank | undefined): [number, number] {
  if (role === 'artist') return [-1, 0];
  const family = FAMILY_ORDER.indexOf(rank?.family ?? '');
  return [family < 0 ? FAMILY_ORDER.length : family, rank?.position ?? 999];
}
/** Roles, most important first; ties to the more often. */
export function byImportance(roles: Iterable<[string, number]>, ranks: Map<string, RoleRank>): string[] {
  return [...roles]
    .map(([role, n]) => ({ role, n, rank: importance(role, ranks.get(role)) }))
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || b.n - a.n || a.role.localeCompare(b.role))
    .map((r) => r.role);
}

/** Who else is on at least this share of the songs (and on three at the least) counts as a regular. */
const REGULAR_SHARE = 0.3;
const REGULARS_SHOWN = 8;

interface Credits {
  ids: string[];
  songs: number;
  first: number | null;
  last: number | null;
  regulars: CollectiveRegular[];
  albumIds: string[];
}

/** What the credits say: kept per library state (an import can add a credit), keyed by members and years. */
async function credits(groupId: string, key: string): Promise<Credits | null> {
  return byLibrary(`collective-about:v6:${groupId}:${key}`, null, async () => {
    const ids = await collectiveSongIds(groupId);
    if (ids.length === 0) return null;
    const list = JSON.stringify(ids);
    const [songs, roles, people, albums, group] = await env.DB.batch([
      // Versions of one song (the acoustic, the live take) are one song.
      env.DB.prepare(
        // Dated as collectiveSongIds dates them: the song's own date, else its first release's.
        `SELECT count(DISTINCT coalesce(r.work_id, r.id)) AS n,
                min(nullif(CAST(substr(d.released, 1, 4) AS INTEGER), 0)) AS first,
                max(nullif(CAST(substr(d.released, 1, 4) AS INTEGER), 0)) AS last
         FROM json_each(?1) j JOIN recording r ON r.id = j.value
         JOIN (SELECT r2.id, coalesce(r2.first_release_date,
                 (SELECT min(x.date) FROM track t JOIN release x ON x.id = t.release_id WHERE t.recording_id = r2.id)) AS released
               FROM json_each(?1) j2 JOIN recording r2 ON r2.id = j2.value) d ON d.id = r.id`,
      ).bind(list),
      env.DB.prepare(
        `SELECT c.artist_id, c.role, count(DISTINCT c.entity_id) AS n, cr.family, cr.position
         FROM json_each(?1) j JOIN artist_credit c ON c.entity_type = 'recording' AND c.entity_id = j.value
         LEFT JOIN credit_role cr ON cr.id = c.role
         GROUP BY c.artist_id, c.role`,
      ).bind(list),
      env.DB.prepare(
        `SELECT a.id, a.name, count(DISTINCT c.entity_id) AS n
         FROM json_each(?1) j JOIN artist_credit c ON c.entity_type = 'recording' AND c.entity_id = j.value
         JOIN artist a ON a.id = c.artist_id
         GROUP BY a.id`,
      ).bind(list),
      env.DB.prepare(
        `SELECT ra.release_group_id AS id, count(*) AS n, min(g.first_release_date) AS released
         FROM json_each(?1) j JOIN v_recording_album ra ON ra.recording_id = j.value
         JOIN release_group g ON g.id = ra.release_group_id
         WHERE ra.release_group_id IS NOT NULL
         GROUP BY ra.release_group_id
         ORDER BY n DESC, released`,
      ).bind(list),
      env.DB.prepare(
        `SELECT l.artist_id AS id, a.name FROM artist_link l JOIN artist a ON a.id = l.artist_id
         WHERE l.other_id = ?1 AND l.kind = 'member_of' ORDER BY a.sort_name`,
      ).bind(groupId),
    ]);
    const total = (songs!.results[0] as { n: number; first: number | null; last: number | null }) ?? { n: 0, first: null, last: null };
    const memberRows = group!.results as { id: string; name: string }[];
    const memberIds = new Set(memberRows.map((m) => m.id));
    const roleRows = roles!.results as ({ artist_id: string; role: string; n: number } & RoleRank)[];
    const ranks = new Map(roleRows.map((r) => [SAME_AS[r.role] ?? r.role, { family: r.family, position: r.position }]));

    // Each person's roles, the same kinds folded together, most important first.
    const rolesOf = new Map<string, Map<string, number>>();
    for (const r of roleRows) {
      const role = SAME_AS[r.role] ?? r.role;
      const theirs = rolesOf.get(r.artist_id) ?? new Map<string, number>();
      theirs.set(role, Math.max(theirs.get(role) ?? 0, r.n));
      rolesOf.set(r.artist_id, theirs);
    }
    const ordered = (id: string) => byImportance(rolesOf.get(id) ?? new Map(), ranks).map(roleName);

    const needed = Math.max(3, Math.ceil(ids.length * REGULAR_SHARE));
    const regulars = (people!.results as { id: string; name: string; n: number }[])
      .filter((p) => !memberIds.has(p.id) && p.id !== groupId && p.n >= needed)
      .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name))
      .slice(0, REGULARS_SHOWN)
      .map((p) => ({ id: p.id, name: p.name, songs: p.n, role: ordered(p.id)[0] ?? '' }));

    return {
      ids,
      songs: total.n,
      first: total.first || null,
      last: total.last || null,
      regulars,
      albumIds: (albums!.results as { id: string }[]).map((a) => a.id),
    };
  });
}

const yearOf = (date: string | null): number | null => (date ? Number(date.slice(0, 4)) || null : null);

/** All of it, for the group's page; null when it is not a collective or has no songs together. */
export async function collectiveAbout(groupId: string, viewerId: string | null): Promise<CollectiveAbout | null> {
  const key = await collectiveKey(groupId);
  if (!key) return null;
  const found = await credits(groupId, key);
  if (!found) return null;
  const [ranked, albums, dates] = await Promise.all([
    rankedArtistTracks(groupId, viewerId, 'together'),
    releaseGroupsByIds(found.albumIds, viewerId),
    env.DB.prepare(`SELECT begin_date, end_date FROM artist WHERE id = ?`).bind(groupId).first<{ begin_date: string | null; end_date: string | null }>(),
  ]);
  const scored = ranked.filter((t) => t.quality_score !== null);
  const order = new Map(found.albumIds.map((id, i) => [id, i]));
  const begin = yearOf(dates?.begin_date ?? null);
  const end = yearOf(dates?.end_date ?? null);
  return {
    from: begin ?? found.first,
    to: begin ? end : found.last,
    ended: end !== null,
    songs: found.songs,
    rated: scored.length,
    average: scored.length ? scored.reduce((sum, t) => sum + t.quality_score!, 0) / scored.length : null,
    plays: ranked.reduce((sum, t) => sum + t.plays, 0),
    regulars: found.regulars,
    albums: [...albums].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)),
    songIds: found.ids,
    key: `${groupId}:${key}`,
  };
}

export interface CollectiveSongWith {
  id: string;
  title: string;
  year: number | null;
  /** What the other person did on it: "Mixing engineer, Producer". */
  roles: string[];
  album_title: string | null;
  art_key: string | null;
  quality_score: number | null;
  personal_score: number | null;
}

/**
 * A collective's songs that one other person is on (a regular under
 * "Often with them": Travis Mendes on Stupid Deep and the rest), oldest
 * first, with what they did on each. Versions of one song are one row,
 * the rated or earliest standing for it.
 */
export async function collectiveSongsWith(groupId: string, otherId: string, viewerId: string | null): Promise<CollectiveSongWith[]> {
  const key = await collectiveKey(groupId);
  if (!key) return [];
  const found = await credits(groupId, key);
  if (!found) return [];
  const [{ results }, ranked] = await Promise.all([
    env.DB.prepare(
      `SELECT r.id, r.title, r.work_id,
              coalesce(r.first_release_date,
                       (SELECT min(x.date) FROM track t JOIN release x ON x.id = t.release_id WHERE t.recording_id = r.id)) AS released,
              group_concat(DISTINCT c.role) AS roles
       FROM json_each(?1) j
       JOIN artist_credit c ON c.entity_type = 'recording' AND c.entity_id = j.value AND c.artist_id = ?2
       JOIN recording r ON r.id = j.value
       GROUP BY r.id`,
    )
      .bind(JSON.stringify(found.ids), otherId)
      .all<{ id: string; title: string; work_id: string | null; released: string | null; roles: string }>(),
    rankedArtistTracks(groupId, viewerId, 'together'),
  ]);
  const scores = new Map(ranked.map((t) => [t.id, t]));
  // One row a song: the rated version, else the earliest.
  const songs = new Map<string, (typeof results)[number] & { roleSet: Set<string> }>();
  for (const r of [...results].sort((a, b) => (a.released ?? '9999').localeCompare(b.released ?? '9999'))) {
    const k = r.work_id ?? r.id;
    const had = songs.get(k);
    const roleSet = new Set([...(had?.roleSet ?? []), ...r.roles.split(',').map((x) => SAME_AS[x] ?? x)]);
    if (!had || (scores.has(r.id) && !scores.has(had.id))) songs.set(k, { ...r, roleSet });
    else had.roleSet = roleSet;
  }
  const list = [...songs.values()].sort((a, b) => (a.released ?? '9999').localeCompare(b.released ?? '9999') || a.title.localeCompare(b.title));
  const used = [...new Set(results.flatMap((r) => r.roles.split(',')))];
  const [places, { results: rankRows }] = await Promise.all([
    trackPlaces(list.map((s) => s.id)),
    env.DB.prepare(`SELECT id, family, position FROM credit_role WHERE id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(used))
      .all<RoleRank & { id: string }>(),
  ]);
  const ranks = new Map(rankRows.map((r) => [SAME_AS[r.id] ?? r.id, r]));
  return list.map((s) => ({
    id: s.id,
    title: s.title,
    year: yearOf(s.released),
    roles: byImportance([...s.roleSet].map((r) => [r, 0] as [string, number]), ranks).map(roleName),
    album_title: places[s.id]?.album_title ?? null,
    art_key: places[s.id]?.art_key ?? null,
    quality_score: scores.get(s.id)?.quality_score ?? null,
    personal_score: scores.get(s.id)?.personal_score ?? null,
  }));
}
