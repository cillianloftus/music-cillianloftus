/**
 * What each genre is, from Wikipedia (11 Dec, Cillian: "genre pages should
 * have descriptions ... somewhere reputable"). The genre is found on
 * Wikidata as a music genre (instance of Q188451) by its name, or its name
 * with "music" after it ("pop" is "pop music" there), and its English
 * Wikipedia article's opening summary is kept with a link to the article.
 * Asked once a genre (lookup_log, 'wikipedia'); filled only where empty.
 */

import { env } from 'cloudflare:workers';

const WIKIDATA = 'https://query.wikidata.org/sparql';
const HEADERS = { 'User-Agent': 'music-cillianloftus/0.1 ( https://music.cillianloftus.com )' };

interface Found {
  wikidataId: string;
  title: string;
}

/** Each name's music-genre item on Wikidata and its English article, if it has both. */
export async function genresOnWikidata(names: string[], fetcher: typeof fetch = fetch): Promise<Map<string, Found>> {
  const out = new Map<string, Found>();
  if (names.length === 0) return out;
  const literal = (s: string) => `"${s.replace(/["\\\r\n]/g, ' ')}"@en`;
  const values = names.flatMap((n) => [literal(n), literal(`${n} music`)]);
  const query = `SELECT ?name ?genre ?title WHERE {
    VALUES ?name { ${values.join(' ')} }
    ?genre rdfs:label ?name ; wdt:P31 wd:Q188451 .
    ?article schema:about ?genre ; schema:isPartOf <https://en.wikipedia.org/> ; schema:name ?title .
  }`;
  const res = await fetcher(WIKIDATA, {
    method: 'POST',
    headers: { ...HEADERS, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/sparql-results+json' },
    body: new URLSearchParams({ query }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) throw new Error(`Wikidata returned ${res.status}`);
  const json = (await res.json()) as { results: { bindings: { name: { value: string }; genre: { value: string }; title: { value: string } }[] } };
  const byLower = new Map(names.map((n) => [n.toLowerCase(), n]));
  for (const b of json.results.bindings) {
    const label = b.name.value.toLowerCase();
    const exact = byLower.get(label);
    const name = exact ?? byLower.get(label.replace(/ music$/, ''));
    if (!name) continue;
    // The exact name wins over "<name> music" when both exist.
    if (out.has(name) && !exact) continue;
    out.set(name, { wikidataId: b.genre.value.replace(/^.*\//, ''), title: b.title.value });
  }
  return out;
}

/** The article's opening summary and its address. */
export async function wikipediaSummary(title: string, fetcher: typeof fetch = fetch): Promise<{ text: string; url: string } | null> {
  const res = await fetcher(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`, { headers: HEADERS });
  if (!res.ok) return null;
  const page = (await res.json()) as { type?: string; extract?: string; content_urls?: { desktop?: { page?: string } } };
  if (page.type !== 'standard' || !page.extract) return null;
  const url = page.content_urls?.desktop?.page ?? '';
  if (!/^https:\/\/[a-z-]+\.wikipedia\.org\//.test(url)) return null;
  const text = page.extract.length > 2000 ? `${page.extract.slice(0, 1990).replace(/\s+\S*$/, '')}…` : page.extract;
  return { text, url };
}

/** Genres not yet asked about, a batch at a time, until the budget runs out. */
export async function fillGenreAbout(opts: { budgetMs?: number; fetcher?: typeof fetch } = {}): Promise<{ described: number; asked: number; left: number }> {
  const started = Date.now();
  const budget = opts.budgetMs ?? 25_000;
  const fetcher = opts.fetcher ?? fetch;
  const { results } = await env.DB.prepare(
    `SELECT g.id, g.name FROM genre g
     WHERE g.description IS NULL
       AND NOT EXISTS (SELECT 1 FROM lookup_log l WHERE l.source = 'wikipedia' AND l.entity_id = g.id)
       AND NOT EXISTS (SELECT 1 FROM field_override o WHERE o.entity_type = 'genre' AND o.entity_id = g.id AND o.field = 'description')
     ORDER BY g.name`,
  ).all<{ id: string; name: string }>();
  let described = 0;
  let asked = 0;
  for (let i = 0; i < results.length; i += 40) {
    if (Date.now() - started > budget) break;
    const batch = results.slice(i, i + 40);
    const found = await genresOnWikidata(
      batch.map((g) => g.name),
      fetcher,
    );
    for (const g of batch) {
      if (Date.now() - started > budget) break;
      const hit = found.get(g.name);
      const summary = hit ? await wikipediaSummary(hit.title, fetcher).catch(() => null) : null;
      await env.DB.batch([
        env.DB.prepare(`UPDATE genre SET wikidata_id = coalesce(wikidata_id, ?2), description = ?3, description_url = ?4 WHERE id = ?1 AND description IS NULL`).bind(
          g.id,
          hit?.wikidataId ?? null,
          summary?.text ?? null,
          summary?.url ?? null,
        ),
        env.DB.prepare(
          `INSERT INTO lookup_log (source, entity_id, found) VALUES ('wikipedia', ?, ?)
           ON CONFLICT (source, entity_id) DO UPDATE SET found = excluded.found, looked_at = excluded.looked_at`,
        ).bind(g.id, summary ? 1 : 0),
      ]);
      asked += 1;
      if (summary) described += 1;
    }
  }
  return { described, asked, left: results.length - asked };
}
