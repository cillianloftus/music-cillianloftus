/**
 * Artists worth bringing into the library (migration 0087), each with why:
 *
 * - played: songs of theirs played here, none of their albums imported
 *   (listens not matched to the catalogue, by artist);
 * - alike: who ListenBrainz's listeners play alongside the artists rated
 *   highest here, summed across them, so a name close to several
 *   favourites leads (Last.fm's similar artists went behind its Pro plan);
 * - featured: guests on songs rated highly, with no releases of their own here.
 *
 * Artists who already have releases here, and suggestions turned down, are
 * left out. Worked out once a day (ListenBrainz is asked a dozen questions), the
 * turned-down ones taken out on every read.
 */

import { env } from 'cloudflare:workers';
import { ownerId } from './auth/user';
import { libraryFacts } from './discover';
import { byDay } from './library-cache';
import { similarArtistsByMbid } from './sources/listenbrainz';
import { normaliseName } from './text';

export interface ArtistSuggestion {
  /** normaliseName of the name: what a dismissal is kept by. */
  key: string;
  name: string;
  /** Something resolveArtist (discography.ts) can find them by: a MusicBrainz link, or the name. */
  importAs: string;
  /** Their page here, when they are in the library at all (a guest, say). */
  href: string | null;
  kind: 'played' | 'alike' | 'featured';
  reason: string;
  weight: number;
}

const SHOW = 12;

/**
 * Who has releases of their own here: their names and other names, as keys,
 * and their MusicBrainz ids (Ye is here as Kanye West, same id).
 */
async function withReleases(): Promise<{ names: Set<string>; mbids: Set<string> }> {
  const { results } = await env.DB.prepare(
    `WITH here AS (SELECT DISTINCT artist_id FROM artist_credit WHERE entity_type = 'release_group' AND +role = 'primary')
     SELECT a.name, a.mbid FROM here h JOIN artist a ON a.id = h.artist_id
     UNION ALL SELECT x.name, NULL FROM here h JOIN artist_alias x ON x.artist_id = h.artist_id`,
  ).all<{ name: string; mbid: string | null }>();
  return {
    names: new Set(results.map((r) => normaliseName(r.name))),
    mbids: new Set(results.map((r) => r.mbid).filter((m): m is string => Boolean(m))),
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-GB')} ${n === 1 ? one : many}`;
const list = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

async function gather(): Promise<ArtistSuggestion[]> {
  const owner = await ownerId();
  if (!owner) return [];
  const [have, facts, played] = await Promise.all([
    withReleases(),
    libraryFacts(owner),
    env.DB.prepare(
      `SELECT t.artist AS name, t.artist_key AS key, count(*) AS plays, count(DISTINCT t.key) AS songs
       FROM listen_track t JOIN play p ON p.track_key = t.key AND p.counted = 1
       WHERE t.recording_id IS NULL
       GROUP BY t.artist_key ORDER BY plays DESC LIMIT 60`,
    ).all<{ name: string; key: string; plays: number; songs: number }>(),
  ]);
  const out = new Map<string, ArtistSuggestion>();
  const offer = (s: ArtistSuggestion) => {
    if (!s.key || have.names.has(s.key)) return;
    const mbid = /musicbrainz\.org\/artist\/([0-9a-f-]{36})/.exec(s.importAs)?.[1];
    if (mbid && have.mbids.has(mbid)) return;
    const there = out.get(s.key);
    if (!there || there.weight < s.weight) out.set(s.key, s);
  };

  // Played here, nothing of theirs imported: the surest sign.
  for (const p of played.results) {
    // Several songs, not one on repeat: a soundtrack song or a viral one says little about the artist.
    if (p.plays < 8 || p.songs < 2) continue;
    offer({ key: normaliseName(p.name), name: p.name, importAs: p.name, href: null, kind: 'played', reason: `Played ${plural(p.plays, 'time')}, across ${plural(p.songs, 'song')}, with none of their albums here`, weight: 1000 + p.plays });
  }

  // Guests on songs rated highly, with nothing of their own here.
  const guests = new Map<string, { id: string; name: string; tracks: number; best: number }>();
  for (const f of facts) {
    if (f.score < 80) continue;
    for (const c of f.credits) {
      if (c.role !== 'featured') continue;
      const g = guests.get(c.id) ?? { id: c.id, name: c.name, tracks: 0, best: 0 };
      g.tracks += 1;
      g.best = Math.max(g.best, f.score);
      guests.set(c.id, g);
    }
  }
  const guestIds = [...guests.values()].filter((g) => g.tracks >= 2).map((g) => g.id);
  const mbids = guestIds.length
    ? new Map(
        (
          await env.DB.prepare(`SELECT id, mbid FROM artist WHERE id IN (SELECT value FROM json_each(?)) AND mbid IS NOT NULL`)
            .bind(JSON.stringify(guestIds))
            .all<{ id: string; mbid: string }>()
        ).results.map((r) => [r.id, r.mbid]),
      )
    : new Map<string, string>();
  for (const id of guestIds) {
    const g = guests.get(id)!;
    const mbid = mbids.get(id);
    offer({
      key: normaliseName(g.name),
      name: g.name,
      importAs: mbid ? `https://musicbrainz.org/artist/${mbid}` : g.name,
      href: `/artist/${id}`,
      kind: 'featured',
      reason: `A guest on ${plural(g.tracks, 'song')} you rate 80 or more`,
      weight: g.tracks * 10 + g.best / 10,
    });
  }

  // Who ListenBrainz pairs with the favourites here.
  {
    const byArtist = new Map<string, { id: string; name: string; scores: number[] }>();
    for (const f of facts)
      for (const c of f.credits) {
        if (c.role !== 'primary') continue;
        const a = byArtist.get(c.id) ?? { id: c.id, name: c.name, scores: [] };
        a.scores.push(f.score);
        byArtist.set(c.id, a);
      }
    // A favourite: rated often and highly (an average weighted by how much there is to go on).
    const favourites = [...byArtist.values()]
      .filter((a) => a.scores.length >= 5)
      .map((a) => ({ ...a, worth: (a.scores.reduce((x, y) => x + y, 0) / a.scores.length) * Math.log(a.scores.length) }))
      .sort((a, b) => b.worth - a.worth)
      .slice(0, 12);
    const favMbids = new Map(
      (
        await env.DB.prepare(`SELECT id, mbid FROM artist WHERE id IN (SELECT value FROM json_each(?))`)
          .bind(JSON.stringify(favourites.map((f) => f.id)))
          .all<{ id: string; mbid: string | null }>()
      ).results.map((r) => [r.id, r.mbid]),
    );
    const alike = new Map<string, { name: string; mbid: string | null; score: number; because: string[] }>();
    for (const fav of favourites) {
      const mbid = favMbids.get(fav.id);
      if (!mbid) continue;
      const similar = await similarArtistsByMbid(mbid, 30).catch(() => []);
      for (const s of similar) {
        const key = normaliseName(s.name);
        const a = alike.get(key) ?? { name: s.name, mbid: s.mbid, score: 0, because: [] };
        a.score += s.match;
        if (!a.because.includes(fav.name)) a.because.push(fav.name);
        alike.set(key, a);
      }
    }
    for (const [key, a] of alike) {
      if (a.score < 0.5) continue;
      offer({
        key,
        name: a.name,
        importAs: a.mbid ? `https://musicbrainz.org/artist/${a.mbid}` : a.name,
        href: null,
        kind: 'alike',
        reason: `Close to ${list(a.because.slice(0, 3))}${a.because.length > 3 ? ` and ${a.because.length - 3} more you rate highly` : ''}`,
        weight: 100 + a.score * 50 + a.because.length * 20,
      });
    }
  }
  return [...out.values()].sort((a, b) => b.weight - a.weight).slice(0, 60);
}

/** Today's suggestions, minus any turned down: the strongest first, a few of each kind. */
export async function artistSuggestions(limit = SHOW): Promise<ArtistSuggestion[]> {
  const [all, dismissed] = await Promise.all([
    byDay('artist-suggestions:v3', gather),
    env.DB.prepare(`SELECT name_key FROM artist_suggestion_dismissed`).all<{ name_key: string }>(),
  ]);
  const gone = new Set(dismissed.results.map((d) => d.name_key));
  const left = all.filter((s) => !gone.has(s.key));
  // Taken in turn from each kind (played, alike, guests), so no one kind fills the row.
  const kinds = (['played', 'alike', 'featured'] as const).map((k) => left.filter((s) => s.kind === k));
  const out: ArtistSuggestion[] = [];
  for (let i = 0; out.length < limit && kinds.some((k) => k[i]); i++) for (const k of kinds) if (k[i] && out.length < limit) out.push(k[i]!);
  return out;
}

export async function dismissSuggestion(key: string): Promise<void> {
  await env.DB.prepare(`INSERT INTO artist_suggestion_dismissed (name_key) VALUES (?) ON CONFLICT DO NOTHING`).bind(key).run();
}
