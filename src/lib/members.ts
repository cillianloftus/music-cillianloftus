/**
 * What each member of a group brings to it (11 Dec, Cillian: "who plays
 * what instruments, who does lead vocals"), read from their credits on the
 * group's songs: its own, and for a collective the songs they made together
 * (collective.ts). Every member writes and produces in Glory Sound Prep;
 * what tells them apart is who is the artist and who programs the drums.
 *
 * A role counts for a member by how often they hold it on the songs they
 * are on, less the more of the other members share it: lead vocals on most
 * songs beat the writing credit everyone has, and a one-off (handclaps on
 * one song) beats neither.
 */

import { env } from 'cloudflare:workers';
import { collectiveKey, collectiveSongIds } from './collective';
import { SAME_AS, importance, roleName, type RoleRank } from './collective-about';
import { byLibrary } from './library-cache';

/** The most roles shown for one member. */
export const ROLES_SHOWN = 3;

/** How much a role shared by every other member counts, against one theirs alone. */
const SHARED_WEIGHT = 0.1;

/** A role on fewer than this share of a member's songs says little about them. */
const TELLING_SHARE = 0.15;

/** member id -> their most telling roles, most telling first ("Lead vocals", "Guitar", "Writer"). */
export async function memberRoles(groupId: string): Promise<Map<string, string[]>> {
  const together = await collectiveKey(groupId);
  const rows = await byLibrary(`member-roles:v1:${groupId}:${together}`, null, async () => {
    const ids = together ? await collectiveSongIds(groupId) : [];
    const { results } = await env.DB.prepare(
      `WITH members AS (SELECT artist_id FROM artist_link WHERE other_id = ?1 AND kind = 'member_of'),
       songs AS (
         SELECT entity_id AS id FROM artist_credit WHERE artist_id = ?1 AND entity_type = 'recording' AND role = 'primary'
         UNION
         SELECT value FROM json_each(?2)
       )
       SELECT c.artist_id, c.role, count(DISTINCT c.entity_id) AS n, cr.family, cr.position
       FROM songs s
       JOIN artist_credit c ON c.entity_type = 'recording' AND c.entity_id = s.id
       LEFT JOIN credit_role cr ON cr.id = c.role
       WHERE c.artist_id IN (SELECT artist_id FROM members)
       GROUP BY c.artist_id, c.role`,
    )
      .bind(groupId, JSON.stringify(ids))
      .all<{ artist_id: string; role: string; n: number } & RoleRank>();
    // And how many songs each member is on at all, whatever they did.
    const { results: on } = await env.DB.prepare(
      `WITH songs AS (
         SELECT entity_id AS id FROM artist_credit WHERE artist_id = ?1 AND entity_type = 'recording' AND role = 'primary'
         UNION
         SELECT value FROM json_each(?2)
       )
       SELECT c.artist_id, count(DISTINCT c.entity_id) AS n
       FROM songs s JOIN artist_credit c ON c.entity_type = 'recording' AND c.entity_id = s.id
       WHERE c.artist_id IN (SELECT artist_id FROM artist_link WHERE other_id = ?1 AND kind = 'member_of')
       GROUP BY c.artist_id`,
    )
      .bind(groupId, JSON.stringify(ids))
      .all<{ artist_id: string; n: number }>();
    return { roles: results, on };
  });
  return telling(rows.roles, new Map(rows.on.map((r) => [r.artist_id, r.n])));
}

/** The scoring itself, apart from the reading: each member's most telling roles. */
export function telling(rows: ({ artist_id: string; role: string; n: number } & RoleRank)[], songsOn: Map<string, number>): Map<string, string[]> {
  // Kinds folded together (composer and lyricist are writing), each at its most songs.
  const held = new Map<string, Map<string, number>>();
  const ranks = new Map<string, RoleRank>();
  for (const r of rows) {
    const role = SAME_AS[r.role] ?? r.role;
    ranks.set(role, ranks.get(role) ?? { family: r.family, position: r.position });
    const theirs = held.get(r.artist_id) ?? new Map<string, number>();
    theirs.set(role, Math.max(theirs.get(role) ?? 0, r.n));
    held.set(r.artist_id, theirs);
  }
  const holders = new Map<string, number>();
  for (const roles of held.values()) for (const role of roles.keys()) holders.set(role, (holders.get(role) ?? 0) + 1);
  const others = Math.max(1, held.size - 1);

  const out = new Map<string, string[]>();
  for (const [member, roles] of held) {
    const songs = Math.max(1, songsOn.get(member) ?? 0);
    const scored = [...roles].map(([role, n]) => {
      const shared = held.size > 1 ? (holders.get(role)! - 1) / others : 0;
      return { role, score: (n / songs) * (1 - (1 - SHARED_WEIGHT) * shared), rank: importance(role, ranks.get(role)) };
    });
    scored.sort((a, b) => b.score - a.score || a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.role.localeCompare(b.role));
    // What only some of them do, and do often enough to say something
    // (not handclaps on one song); what they all do only when it is all they do.
    const everyone = (role: string) => held.size > 1 && holders.get(role) === held.size;
    const telling = scored.filter((x) => !everyone(x.role) && (roles.get(x.role)! / songs >= TELLING_SHARE));
    out.set(member, (telling.length > 0 ? telling : scored).slice(0, ROLES_SHOWN).map((x) => roleName(x.role)));
  }
  return out;
}
