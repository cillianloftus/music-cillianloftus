import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { ownerId } from '../../../../lib/auth/user';
import { abortAudioParts, AUDIO_FORMATS, fillLength, finishAudioParts, PART_BYTES, putAudioPart, startAudioParts, type AudioFormat } from '../../../../lib/audio';

/**
 * A file over 100 MB, in parts (audio.ts startAudioParts): POST ?step=start
 * with what it is, PUT ?step=part with each part's bytes, POST ?step=finish
 * with the parts' etags (or ?step=abort). The owner's only, as upload.ts.
 */
async function owner(locals: App.Locals): Promise<boolean> {
  return Boolean(locals.user && locals.user.id === (await ownerId()));
}

export const POST: APIRoute = async ({ request, url, locals }) => {
  if (!(await owner(locals))) return new Response(null, { status: 403 });
  const step = url.searchParams.get('step');
  try {
    if (step === 'start') {
      const recordingId = url.searchParams.get('recording') ?? '';
      const path = url.searchParams.get('path') ?? '';
      const format = url.searchParams.get('format') ?? '';
      const checksum = url.searchParams.get('checksum');
      if (!(format in AUDIO_FORMATS)) return Response.json({ error: 'Not an audio format the player knows.' }, { status: 400 });
      if (!path || path.length > 1000) return Response.json({ error: 'No file path.' }, { status: 400 });
      if (checksum !== null && !/^[0-9a-f]{64}$/.test(checksum)) return Response.json({ error: 'A bad checksum.' }, { status: 400 });
      const known = await env.DB.prepare(`SELECT 1 AS yes FROM recording WHERE id = ?`).bind(recordingId).first();
      if (!known) return Response.json({ error: 'That song is not in the library.' }, { status: 404 });
      return Response.json({ ...(await startAudioParts({ recordingId, path, format: format as AudioFormat, checksum })), partBytes: PART_BYTES });
    }
    if (step === 'finish') {
      const body = (await request.json()) as { fileId: string; key: string; uploadId: string; size: number; parts: { partNumber: number; etag: string }[]; lufs?: number; lengthMs?: number };
      await finishAudioParts(body);
      if (typeof body.lufs === 'number' && Number.isFinite(body.lufs) && body.lufs > -70 && body.lufs < 5) {
        await env.DB.prepare(`UPDATE file SET loudness_lufs = ? WHERE id = ?`).bind(body.lufs, body.fileId).run();
      }
      if (typeof body.lengthMs === 'number') {
        const file = await env.DB.prepare(`SELECT recording_id FROM file WHERE id = ?`).bind(body.fileId).first<{ recording_id: string }>();
        if (file) await fillLength(file.recording_id, body.lengthMs);
      }
      return Response.json({ id: body.fileId });
    }
    if (step === 'abort') {
      const body = (await request.json()) as { key: string; uploadId: string };
      await abortAudioParts(body.key, body.uploadId);
      return Response.json({ ok: true });
    }
    return Response.json({ error: 'Unknown step.' }, { status: 400 });
  } catch (error) {
    console.error('Parted upload failed', step, error);
    return Response.json({ error: 'That part of the upload failed.' }, { status: 500 });
  }
};

export const PUT: APIRoute = async ({ request, url, locals }) => {
  if (!(await owner(locals))) return new Response(null, { status: 403 });
  const key = url.searchParams.get('key') ?? '';
  const uploadId = url.searchParams.get('uploadId') ?? '';
  const part = Number(url.searchParams.get('part'));
  const size = Number(request.headers.get('content-length'));
  if (!/^audio\/[0-9a-f-]{36}\.[a-z0-9]+$/.test(key) || !uploadId) return Response.json({ error: 'Which upload?' }, { status: 400 });
  if (!Number.isInteger(part) || part < 1 || part > 10_000) return Response.json({ error: 'Which part?' }, { status: 400 });
  if (!Number.isFinite(size) || size <= 0 || size > PART_BYTES) return Response.json({ error: 'A part of the wrong size.' }, { status: 413 });
  if (!request.body) return Response.json({ error: 'No audio arrived.' }, { status: 400 });
  try {
    return Response.json({ etag: await putAudioPart(key, uploadId, part, size, request.body) });
  } catch (error) {
    console.error('Audio part failed', key, part, error);
    return Response.json({ error: 'That part did not arrive.' }, { status: 500 });
  }
};
