/**
 * What this device already has of your uploaded files, and which of them a
 * set of filters keeps (/manage/files/download). The folder itself is
 * looked in, so files put there another way count, and ones deleted since
 * do not.
 */

export interface DeviceFile {
  id: string;
  /** Its name on disk when it was uploaded. */
  name: string;
  /** Where it goes: Artist, Album, then 01 Title.flac. */
  dir: string[];
  file: string;
  bytes: number;
  title: string;
  album: string;
  artists: string[];
  genres: string[];
  year: number | null;
  format: string;
  score: number | null;
  levelled: boolean;
}

/** A file met in the folder: its path from there, and its size. */
export interface Found {
  path: string;
  size: number;
}

/** Here; a file of another size in its place (an older upload, say); or not here. */
export type Where = 'here' | 'other' | 'missing';

/** A name as it is compared: whatever a browser or phone does to case, accents, symbols and copies ("Song (1).flac"). */
export function plainName(name: string): string {
  const [, base = '', ext = ''] = /^(.*?)(\.[a-z0-9]{2,5})?$/is.exec(name.normalize('NFC').toLowerCase()) ?? [];
  return (
    base
      .replace(/\s*\(\d{1,2}\)$/, '')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim() + ext
  );
}

const plainPath = (path: string) => path.normalize('NFC').toLowerCase();

/** The names worth asking the size of: every other file in the folder is passed over unread. */
export function wantedNames(files: Pick<DeviceFile, 'name' | 'file'>[]): Set<string> {
  return new Set(files.flatMap((f) => [plainName(f.name), plainName(f.file)]));
}

/**
 * Where each file stands on this device. Its size to the byte, under
 * either of its names, anywhere in the folder, is that file.
 */
export function whereabouts(files: Pick<DeviceFile, 'id' | 'name' | 'dir' | 'file' | 'bytes'>[], found: Found[]): Map<string, Where> {
  const copies = new Set(found.map((f) => `${f.size}:${plainName(f.path.split('/').pop() ?? '')}`));
  // An empty file is a download that never finished.
  const taken = new Set(found.filter((f) => f.size > 0).map((f) => plainPath(f.path)));
  return new Map(
    files.map((f) => {
      const here = copies.has(`${f.bytes}:${plainName(f.file)}`) || copies.has(`${f.bytes}:${plainName(f.name)}`);
      return [f.id, here ? 'here' : taken.has(plainPath([...f.dir, f.file].join('/'))) ? 'other' : 'missing'];
    }),
  );
}

/**
 * Every file in a folder, however deep, whose name is wanted, with its
 * size. Several folders are read at once: phones answer slowly.
 */
export async function lookIn(root: FileSystemDirectoryHandle, wanted: Set<string>, signal?: AbortSignal): Promise<Found[]> {
  const found: Found[] = [];
  const todo: { dir: FileSystemDirectoryHandle; path: string; depth: number }[] = [{ dir: root, path: '', depth: 0 }];
  const read = async ({ dir, path, depth }: (typeof todo)[number]) => {
    try {
      for await (const [name, handle] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
        signal?.throwIfAborted();
        if (handle.kind === 'directory') {
          if (depth < 8) todo.push({ dir: handle as FileSystemDirectoryHandle, path: `${path}${name}/`, depth: depth + 1 });
        } else if (wanted.has(plainName(name))) {
          const file = await (handle as FileSystemFileHandle).getFile().catch(() => null);
          if (file) found.push({ path: path + name, size: file.size });
        }
      }
    } catch (error) {
      // The folder itself gone or refused is worth saying; one inside it that cannot be read is not.
      if (depth === 0 || signal?.aborted) throw error;
    }
  };
  while (todo.length) await Promise.all(todo.splice(0, 8).map(read));
  return found;
}

export interface Filters {
  q: string;
  artist: string;
  genre: string;
  /** The first year of ten: "1990". */
  decade: string;
  /** This score or more; "none" for unrated. */
  score: string;
  format: string;
  /** "yes" or "no". */
  level: string;
}

export const NO_FILTERS: Filters = { q: '', artist: '', genre: '', decade: '', score: '', format: '', level: '' };

/** Letters without case or accents, so "beyonce" finds Beyoncé. */
export const plain = (s: string) => s.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase();

/** Whether the filters keep a file; every word searched for must be in its title, album or artists. */
export function keeps(filters: Filters, f: DeviceFile): boolean {
  if (filters.artist && !f.artists.includes(filters.artist)) return false;
  if (filters.genre && !f.genres.includes(filters.genre)) return false;
  if (filters.decade && (f.year === null || Math.floor(f.year / 10) * 10 !== Number(filters.decade))) return false;
  if (filters.score && (filters.score === 'none' ? f.score !== null : f.score === null || f.score < Number(filters.score))) return false;
  if (filters.format && f.format !== filters.format) return false;
  if (filters.level && f.levelled !== (filters.level === 'yes')) return false;
  const words = plain(filters.q).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = plain([f.title, f.album, ...f.artists, f.dir[0]].join(' '));
  return words.every((w) => text.includes(w));
}
