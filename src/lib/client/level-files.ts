/**
 * Levels uploaded files with Spotify: each fetched back from the store,
 * measured here (loudness.ts) and its loudness saved
 * (api/write/audio/loudness), one at a time, as decoding takes memory.
 * Browser-only (Files, and Download or level).
 */
import { measureLoudness } from './loudness';

export interface ToLevel {
  id: string;
  path: string;
  checksum: string | null;
}

export async function levelFiles<T extends ToLevel>(
  files: T[],
  starting: (index: number, file: T) => void,
  { signal, levelled }: { signal?: AbortSignal; levelled?: (file: T, lufs: number) => void } = {},
): Promise<{ saved: number; failed: number }> {
  let saved = 0;
  let failed = 0;
  for (const [i, f] of files.entries()) {
    if (signal?.aborted) break;
    starting(i, f);
    try {
      const res = await fetch(`/audio/${encodeURIComponent(f.id)}`, { signal: signal ?? null });
      const lufs = res.ok ? await measureLoudness(await res.blob()) : null;
      if (signal?.aborted) break;
      if (lufs === null) throw new Error('not measured');
      const sent = await fetch('/api/write/audio/loudness', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ files: [{ path: f.path, checksum: f.checksum, lufs }] }),
      });
      if (!sent.ok) throw new Error(String(sent.status));
      saved++;
      levelled?.(f, lufs);
    } catch {
      if (signal?.aborted) break;
      failed++;
    }
  }
  return { saved, failed };
}
