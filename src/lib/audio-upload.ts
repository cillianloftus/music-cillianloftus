/**
 * Sending your audio from the browser (Import from files): each file is
 * matched to its song (POST /api/write/audio/match, by checksum first, so
 * a file just catalogued is found at once), then those not yet uploaded
 * are sent to the private store (PUT /api/write/audio/upload), two at a
 * time; one over 100 MB, a Worker's limit for one request, in 50 MB parts
 * (/api/write/audio/parts). Browser-only; nothing here touches the
 * database directly.
 */

import { MAX_AUDIO_BYTES } from './audio-limits';
import { measureLoudness } from './client/loudness';

export interface LocalAudio {
  file: File;
  /** The path as catalogued (with the folder location put in front). */
  path: string;
  format: string;
  checksum: string;
  title: string | null;
  artist: string | null;
  albumArtist: string | null;
  album: string | null;
  lengthMs: number | null;
  mbRecordingId: string | null;
}

export interface UploadReport {
  uploaded: number;
  /** Already uploaded before: nothing sent. */
  already: number;
  failed: number;
  tooBig: number;
  /** Matched no song (an album still importing from MusicBrainz, say). */
  unmatched: string[];
  /** Uploaded before, and measured for loudness now. */
  levelled?: number;
}

type Match = { path: string; recordingId: string | null; uploaded: boolean; measured?: boolean };

/** Larger than this is left on the device: 2 GB, far past any song or set. */
const MAX_PARTED_BYTES = 2 * 1024 ** 3;

/** How long a file plays, as the browser reads it (no decoding), or null. */
function audioLength(file: Blob): Promise<number | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    const done = (ms: number | null) => {
      URL.revokeObjectURL(url);
      resolve(ms);
    };
    audio.preload = 'metadata';
    audio.addEventListener('loadedmetadata', () => done(Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : null), { once: true });
    audio.addEventListener('error', () => done(null), { once: true });
    setTimeout(() => done(null), 10_000);
    audio.src = url;
  });
}

/**
 * A file over 100 MB, in parts: started, sent 50 MB at a time (each part
 * tried twice), joined. A part that will not go gives the upload up, its
 * parts thrown away, so the next try starts clean.
 */
async function uploadInParts(file: File, params: URLSearchParams, lufs: number | null, lengthMs: number | null): Promise<boolean> {
  const start = await fetch(`/api/write/audio/parts?step=start&${params}`, { method: 'POST' }).catch(() => null);
  if (!start?.ok) return false;
  const { fileId, key, uploadId, partBytes } = (await start.json()) as { fileId: string; key: string; uploadId: string; partBytes: number };
  const parts: { partNumber: number; etag: string }[] = [];
  const at = new URLSearchParams({ step: 'part', key, uploadId });
  for (let offset = 0, partNumber = 1; offset < file.size; offset += partBytes, partNumber++) {
    const chunk = file.slice(offset, Math.min(file.size, offset + partBytes));
    at.set('part', String(partNumber));
    let etag: string | null = null;
    for (let attempt = 0; attempt < 2 && !etag; attempt++) {
      const res = await fetch(`/api/write/audio/parts?${at}`, { method: 'PUT', body: chunk }).catch(() => null);
      if (res?.ok) etag = ((await res.json()) as { etag: string }).etag;
    }
    if (!etag) {
      await fetch('/api/write/audio/parts?step=abort', { method: 'POST', body: JSON.stringify({ key, uploadId }) }).catch(() => null);
      return false;
    }
    parts.push({ partNumber, etag });
  }
  const done = await fetch('/api/write/audio/parts?step=finish', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fileId, key, uploadId, size: file.size, parts, lufs: lufs ?? undefined, lengthMs: lengthMs ?? undefined }),
  }).catch(() => null);
  return Boolean(done?.ok);
}

export async function uploadAudio(files: LocalAudio[], progress: (done: number, total: number) => void): Promise<UploadReport> {
  const report: UploadReport = { uploaded: 0, already: 0, failed: 0, tooBig: 0, unmatched: [] };
  const matches = new Map<string, Match>();
  for (let i = 0; i < files.length; i += 500) {
    const res = await fetch('/api/write/audio/match', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        files: files.slice(i, i + 500).map((f) => ({
          path: f.path,
          checksum: f.checksum,
          format: f.format,
          title: f.title,
          artist: f.artist,
          albumArtist: f.albumArtist,
          album: f.album,
          lengthMs: f.lengthMs,
          mbRecordingId: f.mbRecordingId,
        })),
      }),
    }).catch(() => null);
    if (!res?.ok) {
      const reason = ((await res?.json().catch(() => null)) as { error?: string } | null)?.error;
      throw new Error(`The audio could not be matched${res ? ` (${res.status})` : ': no connection'}. ${reason ?? 'Try again in a moment.'}`);
    }
    for (const m of ((await res.json()) as { matches: Match[] }).matches) matches.set(m.path, m);
  }

  const queue: { local: LocalAudio; recordingId: string }[] = [];
  // Uploaded before their loudness was measured (0082): measured now, nothing re-sent but that.
  const unmeasured: LocalAudio[] = [];
  for (const local of files) {
    const m = matches.get(local.path);
    if (!m?.recordingId) report.unmatched.push(local.path);
    else if (m.uploaded) {
      report.already++;
      if (!m.measured) unmeasured.push(local);
    }
    else if (local.file.size > MAX_PARTED_BYTES) report.tooBig++;
    else queue.push({ local, recordingId: m.recordingId });
  }

  const total = queue.length + unmeasured.length;
  let done = 0;
  progress(0, total);
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { local, recordingId } = next;
      const params = new URLSearchParams({ recording: recordingId, path: local.path, format: local.format, checksum: local.checksum });
      // How loud it is, so the player can level it with Spotify's songs.
      const lufs = await measureLoudness(local.file);
      if (lufs !== null) params.set('lufs', String(lufs));
      // And how long it is, for songs whose tags never said (fillLength).
      const lengthMs = await audioLength(local.file);
      if (lengthMs !== null) params.set('length_ms', String(lengthMs));
      const ok =
        local.file.size > MAX_AUDIO_BYTES
          ? await uploadInParts(local.file, params, lufs, lengthMs)
          : Boolean((await fetch(`/api/write/audio/upload?${params}`, { method: 'PUT', body: local.file }).catch(() => null))?.ok);
      if (ok) report.uploaded++;
      else report.failed++;
      progress(++done, total);
    }
  };
  // Two at a time: quicker than one, gentle on a phone's connection.
  await Promise.all([worker(), worker()]);

  // One at a time: decoding a whole file takes memory.
  const levels: { path: string; checksum: string; lufs: number }[] = [];
  for (const local of unmeasured) {
    const lufs = await measureLoudness(local.file);
    if (lufs !== null) levels.push({ path: local.path, checksum: local.checksum, lufs });
    progress(++done, total);
  }
  for (let i = 0; i < levels.length; i += 500) {
    await fetch('/api/write/audio/loudness', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ files: levels.slice(i, i + 500) }),
    }).catch(() => null);
  }
  report.levelled = levels.length;
  return report;
}

/** The report in a sentence. */
export function describeUpload(r: UploadReport): string {
  const parts = [
    r.uploaded ? `${r.uploaded} ${r.uploaded === 1 ? 'file' : 'files'} uploaded` : '',
    r.already ? `${r.already} already uploaded` : '',
    r.failed ? `${r.failed} failed (import the folder again to retry them)` : '',
    r.tooBig ? `${r.tooBig} over 2 GB left on this device` : '',
    r.unmatched.length ? `${r.unmatched.length} not uploaded yet: their album is still importing, so import the folder again once it is done` : '',
  ].filter(Boolean);
  if (parts.length === 0) return 'No audio to upload.';
  const sentence = parts.join('; ');
  return `${sentence[0]!.toUpperCase()}${sentence.slice(1)}. ${r.uploaded || r.already ? 'They play anywhere you are signed in.' : ''}`.trim();
}
