import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { storedToday } from '../../lib/today-playlist';

/** Today's cover (today-cover.ts): the day's picture, gone tomorrow. */
export const GET: APIRoute = async ({ request }) => {
  const key = (await storedToday())?.cover?.key;
  if (!key) return new Response('Not found', { status: 404 });
  const object = await env.ASSET_STORE.get(key, { onlyIf: request.headers });
  if (!object) return new Response('Not found', { status: 404 });
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('ETag', object.httpEtag);
  headers.set('Cache-Control', 'public, no-cache');
  if (!('body' in object)) return new Response(null, { status: 304, headers });
  return new Response(object.body, { headers });
};
