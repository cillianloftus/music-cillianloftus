/**
 * Everything about the song playing, for Now playing's facts at a glance:
 * where it sits (track, album, year), how it sounds (length, tempo,
 * explicit, live), how you hear it (plays, first heard, where it ranks),
 * how far it reaches (listeners), its genres, everyone on it by person
 * rather than by role, its other versions and its samples. The same reads
 * as the song's own page (pages.ts, catalogue.ts), gathered at once.
 */

import { standardTracklist, trackGenres } from './catalogue';
import { libraryFacts } from './discover';
import { roleLabel } from './format';
import { trackListening } from './history';
import { otherVersions, trackAppearances, trackCredits, trackDetail, type Version } from './pages';
import { trackLinks, type LinkedTrack } from './song-links';
import { standing, type Standing } from './standing';
import { yearOf } from './dates';

export interface NowPerson {
  id: string;
  name: string;
  roles: string[];
}

export interface NowFacts {
  id: string;
  quality: number | null;
  personal: number | null;
  album: { id: string; title: string } | null;
  /** "8 of 11", or "8" when the count is not known. */
  position: string | null;
  year: string | null;
  lengthMs: number | null;
  bpm: number | null;
  explicit: boolean;
  /** "Live", "Cover", "Instrumental", joined. */
  kind: string | null;
  plays: { total: number; first: string; last: string; rank: number; of: number } | null;
  listeners: number | null;
  standing: Standing[];
  genres: { id: string; name: string }[];
  people: NowPerson[];
  versions: Version[];
  samples: { label: string; tracks: LinkedTrack[] }[];
}

export async function nowFacts(userId: string, id: string): Promise<NowFacts | null> {
  const track = await trackDetail(id, userId);
  if (!track) return null;
  const [appearances, credits, versions, genres, listening, links, facts] = await Promise.all([
    trackAppearances(id, userId),
    trackCredits(id),
    otherVersions(id, track.work_id, userId),
    trackGenres(id),
    trackListening(userId, id).catch(() => null),
    trackLinks(id),
    track.quality_score !== null ? libraryFacts(userId) : Promise.resolve(null),
  ]);
  // The album it belongs to, as the song's page has it: an album or mixtape before a single.
  const home = appearances.find((a) => a.album.type === 'album' || a.album.type === 'mixtape') ?? appearances[0] ?? null;
  const count = home?.position ? (await standardTracklist(home.album.id, userId)).length : 0;

  // Everyone by person, their roles in the order the credits come (most telling first).
  const people = new Map<string, NowPerson>();
  for (const c of credits) {
    const person = people.get(c.artist_id) ?? { id: c.artist_id, name: c.name, roles: [] };
    const label = roleLabel(c.role, 1, c.role_label);
    if (!person.roles.includes(label)) person.roles.push(label);
    people.set(c.artist_id, person);
  }

  const kind = [track.is_live ? 'Live' : null, track.is_cover ? 'Cover' : null, track.is_instrumental ? 'Instrumental' : null].filter(Boolean).join(' ');
  return {
    id,
    quality: track.quality_score,
    personal: track.personal_score,
    album: home ? { id: home.album.id, title: home.album.title } : null,
    position: home?.position ? (count >= home.position ? `${home.position} of ${count}` : String(home.position)) : null,
    year: home ? yearOf(home.album.first_release_date) : null,
    lengthMs: track.length_ms,
    bpm: track.bpm ? Math.round(track.bpm) : null,
    explicit: Boolean(track.explicit),
    kind: kind || null,
    plays: listening ? { total: listening.total, first: listening.first, last: listening.last, rank: listening.rank, of: listening.of } : null,
    listeners: track.listener_count ?? null,
    standing: facts ? standing(facts, id) : [],
    genres: genres.genres,
    // Most roles first: who made it before who played on it.
    people: [...people.values()].sort((a, b) => b.roles.length - a.roles.length),
    versions,
    samples: [
      { label: 'Samples', tracks: links.samples },
      { label: 'Interpolates', tracks: links.interpolates },
      { label: 'Sampled in', tracks: links.sampledIn },
      { label: 'Interpolated in', tracks: links.interpolatedIn },
    ].filter((g) => g.tracks.length > 0),
  };
}
