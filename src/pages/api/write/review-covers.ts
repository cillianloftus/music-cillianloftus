import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { COVER_OPTION_NAMES, coverOptions } from '../../../lib/covers';

/**
 * The covers each source has for an album with none (the review queue's
 * Cover art tab), to choose one by sight: GET ?anomaly=<id>.
 */
export const GET: APIRoute = async ({ url }) => {
  const id = url.searchParams.get('anomaly') ?? '';
  const target = await env.DB.prepare(
    `SELECT c.release_id FROM anomaly a JOIN v_release_group_canonical c ON c.release_group_id = a.entity_a
     WHERE a.id = ? AND a.kind = 'missing_cover_art'`,
  )
    .bind(id)
    .first<{ release_id: string }>();
  if (!target) return Response.json({ options: [] }, { status: 404 });
  const options = await coverOptions(target.release_id);
  return Response.json(
    { options: options.map((o) => ({ ...o, name: COVER_OPTION_NAMES[o.source] })) },
    { headers: { 'cache-control': 'private, max-age=300' } },
  );
};
