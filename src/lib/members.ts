/**
 * What each member of a group brings to it (11 Dec, Cillian: "who plays
 * what instruments, who does lead vocals"), read from their credits on the
 * group's songs: its own, and for a collective the songs they made together
 * (collective.ts). Every member writes and produces in Glory Sound Prep;
 * what tells them apart is who is the artist and who programs the drums.
 *
 * A role tells by how much more often this member holds it, on the songs
 * they are on, than the others do on theirs: Raul Cubina engineers most of
 * Glory Sound Prep's songs and the others now and then, so Recording
 * engineer is his. Those come first; then what they do most, shared or
 * not (all three write), so each member reads as what they bring.
 */

import { env } from 'cloudflare:workers';
import { collectiveKey, collectiveSongIds } from './collective';
import { SAME_AS, importance, roleName, type RoleRank } from './collective-about';
import { byLibrary } from './library-cache';

/** The most roles shown for one member. */
export const ROLES_SHOWN = 3;

/** How much more often than the others a member must hold a role for it to be theirs. */
const TELLING_LEAD = 0.15;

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
  const share = (member: string, role: string) => (held.get(member)?.get(role) ?? 0) / Math.max(1, songsOn.get(member) ?? 0);

  const out = new Map<string, string[]>();
  for (const [member, roles] of held) {
    const others = [...held.keys()].filter((m) => m !== member);
    const scored = [...roles.keys()].map((role) => {
      const mine = share(member, role);
      const theirs = others.length ? others.reduce((sum, m) => sum + share(m, role), 0) / others.length : 0;
      return { role, mine, lead: mine - theirs, rank: importance(role, ranks.get(role)) };
    });
    const byRank = (a: (typeof scored)[number], b: (typeof scored)[number]) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.role.localeCompare(b.role);
    const own = scored.filter((x) => x.lead >= TELLING_LEAD).sort((a, b) => b.lead - a.lead || byRank(a, b));
    const shared = scored.filter((x) => x.lead < TELLING_LEAD).sort((a, b) => b.mine - a.mine || byRank(a, b));
    // What only they do, then what they do most: both say what they bring.
    const chosen = [...own, ...shared];
    out.set(member, chosen.slice(0, ROLES_SHOWN).map((x) => roleName(x.role)));
  }
  return out;
}
