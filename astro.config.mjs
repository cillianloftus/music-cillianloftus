import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The code that works out what the library caches keep (src/lib/library-cache.ts):
 * the server's data code (src/lib, not the browser's or the tests), every
 * component's and page's frontmatter, and the migrations (a view changed
 * changes what is worked out). A deploy that changes only how pages look or
 * behave in the browser keeps the caches; before, every deploy refilled them
 * all from the database (several deploys a day, a million rows or more each).
 */
function dataId() {
  const hash = createHash('sha256');
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (path.replaceAll('\\', '/') !== 'src/lib/client') walk(path);
      } else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) && path.replaceAll('\\', '/').startsWith('src/lib/')) {
        hash.update(path).update(readFileSync(path));
      } else if (/\.astro$/.test(entry.name)) {
        const text = readFileSync(path, 'utf8');
        const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
        hash.update(path).update(frontmatter);
      } else if (/\.(ts|sql)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) && !path.replaceAll('\\', '/').startsWith('src/lib/client')) {
        hash.update(path).update(readFileSync(path));
      }
    }
  };
  walk('src');
  walk('migrations');
  return hash.digest('hex').slice(0, 12);
}

export default defineConfig({
  output: 'server',
  adapter: cloudflare({
    // Cover art is stored as ready-made derivatives in R2 and served as-is,
    // so no Cloudflare Images binding is needed.
    imageService: 'passthrough',
    // PERSIST_TO points local bindings at another directory, for a throwaway
    // database that tests can write to without touching real local data.
    // Astro runs one dev server per project, so stop the usual one first:
    //   npx wrangler d1 migrations apply music-db --local --persist-to <dir>
    //   PERSIST_TO=<dir> npm run dev
    persistState: process.env.PERSIST_TO ? { path: process.env.PERSIST_TO } : true,
    // The database and image store are production's in development too
    // ("remote": true in wrangler.jsonc). A throwaway or offline run turns
    // that off: PERSIST_TO=<dir> or LOCAL_DB=1.
    remoteBindings: !process.env.PERSIST_TO && process.env.LOCAL_DB !== '1',
  }),
  // Spotify only accepts loopback redirect URIs as IP literals, so the dev
  // server listens on 127.0.0.1 (browsers still resolve localhost to it).
  // Not 0.0.0.0: in development every visitor is signed in as
  // DEV_ACCESS_EMAIL, so the dev server must not be reachable from the LAN.
  // The port is fixed because other local projects hold 4321/4322 on ::1,
  // where "localhost:4321" would silently reach a different site.
  server: { host: '127.0.0.1', port: 4323 },
  // Identity comes from Cloudflare Access on every request; there is no
  // session state, so no SESSION KV namespace should be provisioned.
  session: false,
  // Its badge sits over the phone tab bar in every screenshot.
  devToolbar: { enabled: false },
  // Each build's own id, in every kept page's stamp (src/lib/page-cache.ts),
  // and the data code's (dataId, above), in the library caches' keys.
  vite: { define: { __BUILD_ID__: JSON.stringify(Date.now().toString(36)), __DATA_ID__: JSON.stringify(dataId()) } },
});
