import { env } from 'cloudflare:workers';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1 } from '../test/d1';
import { migratedDb, seedLibrary } from '../test/db';
import { abortAudioParts, finishAudioParts, putAudioPart, startAudioParts } from './audio';

let db: DatabaseSync;
const store = new Map<string, { parts: Map<number, string>; done: boolean; aborted: boolean; key: string }>();

beforeEach(() => {
  db = migratedDb();
  seedLibrary(db);
  (env as { DB: D1Database }).DB = d1(db);
  store.clear();
  const upload = (key: string, uploadId: string) => ({
    uploadPart: async (n: number, body: ReadableStream) => {
      const text = await new Response(body).text();
      store.get(uploadId)!.parts.set(n, text);
      return { partNumber: n, etag: `etag-${n}` };
    },
    complete: async (parts: { partNumber: number; etag: string }[]) => {
      const u = store.get(uploadId)!;
      if (parts.some((p) => !u.parts.has(p.partNumber))) throw new Error('missing part');
      u.done = true;
      return { key };
    },
    abort: async () => void (store.get(uploadId)!.aborted = true),
  });
  (env as unknown as { AUDIO_STORE: unknown }).AUDIO_STORE = {
    createMultipartUpload: async (key: string) => {
      const uploadId = `up-${store.size + 1}`;
      store.set(uploadId, { parts: new Map(), done: false, aborted: false, key });
      return { uploadId, key };
    },
    resumeMultipartUpload: upload,
  };
});

const stream = (text: string) => new Response(text).body!;

describe('a file uploaded in parts', () => {
  it('is catalogued, sent part by part, joined, and marked uploaded', async () => {
    const { fileId, key, uploadId } = await startAudioParts({ recordingId: 'a1', path: 'Live/05 Adult Swim.flac', format: 'flac', checksum: null });
    expect(key).toBe(`audio/${fileId}.flac`);
    const parts = [];
    for (const [n, chunk] of ['first half ', 'second half'].entries()) {
      parts.push({ partNumber: n + 1, etag: await putAudioPart(key, uploadId, n + 1, chunk.length, stream(chunk)) });
    }
    await finishAudioParts({ fileId, key, uploadId, size: 22, parts });
    expect(store.get(uploadId)!.done).toBe(true);
    expect([...store.get(uploadId)!.parts.values()].join('')).toBe('first half second half');
    expect(db.prepare(`SELECT audio_key, audio_bytes, uploaded_at IS NOT NULL AS up FROM file WHERE id = ?`).get(fileId)).toEqual({ audio_key: key, audio_bytes: 22, up: 1 });
  });

  it('will not join into a key that is not the file’s, and can be given up', async () => {
    const { fileId, key, uploadId } = await startAudioParts({ recordingId: 'a1', path: 'x.flac', format: 'flac', checksum: null });
    await expect(finishAudioParts({ fileId, key: 'audio/someone-else.flac', uploadId, size: 1, parts: [] })).rejects.toThrow();
    await abortAudioParts(key, uploadId);
    expect(store.get(uploadId)!.aborted).toBe(true);
  });
});
