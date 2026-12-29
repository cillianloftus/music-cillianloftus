/**
 * Where each uploaded file goes in a music folder on a device
 * (/manage/files/download): Artist / Album / 01 Title.flac.
 */
import type { DownloadFile } from './import/files';

/** Names Windows keeps for itself, with or without an ending. */
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

/** Safe on every phone and computer: no path characters, no trailing dots. */
export function safeName(s: string): string {
  const name =
    s
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120)
      .replace(/[. ]+$/, '') || 'Unknown';
  return RESERVED.test(name) ? `_${name}` : name;
}

export interface Placed {
  /** Its name on disk when it was uploaded. */
  name: string;
  dir: [string, string];
  /** 01 Title.flac, or 2-01 Title.flac from a second disc. */
  file: string;
}

/**
 * Each file's place, by id. Two files that would share one (the same song
 * uploaded twice) get their own, the later upload as "01 Title (2).flac":
 * on one name each download replaced the other, so neither was ever
 * "already there".
 */
export function placeFiles(files: Pick<DownloadFile, 'id' | 'path' | 'title' | 'album_artist' | 'album_title' | 'place' | 'uploaded_at'>[]): Map<string, Placed> {
  const taken = new Set<string>();
  const placed = new Map<string, Placed>();
  const oldestFirst = [...files].sort((a, b) => (a.uploaded_at ?? '').localeCompare(b.uploaded_at ?? '') || a.id.localeCompare(b.id));
  for (const f of oldestFirst) {
    const name = f.path.split(/[\\/]/).pop() || 'audio';
    const ext = /\.[a-z0-9]{2,5}$/i.exec(name)?.[0].toLowerCase() ?? '';
    const disc = f.place == null ? 0 : Math.floor(f.place / 1000);
    const base =
      f.place == null ? safeName(name.replace(/\.[^.]+$/, '')) : safeName(`${disc > 1 ? `${disc}-` : ''}${String(f.place % 1000).padStart(2, '0')} ${f.title}`);
    const dir: [string, string] = [safeName(f.album_artist ?? 'Unknown artist'), safeName(f.album_title ?? 'Other songs')];
    let file = base + ext;
    for (let n = 2; taken.has([...dir, file].join('/').toLowerCase()); n++) file = `${base} (${n})${ext}`;
    taken.add([...dir, file].join('/').toLowerCase());
    placed.set(f.id, { name, dir, file });
  }
  return placed;
}
