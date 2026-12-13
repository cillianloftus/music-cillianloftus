// After `astro build`: the scripts and styles of recent builds go out with this
// one. Kept pages outlive a deploy (page-cache.ts: served, then rendered again
// behind the visit), and so do pages the phone keeps (public/sw.js); both name
// the /_astro files of the build that drew them, which a deploy would remove.
// Their names carry a hash of their content, so old and new never collide.
//
// .kept-assets holds every file seen in the last two weeks, dated when first seen.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';

const BUILT = 'dist/client/_astro';
const KEPT = '.kept-assets';
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;

if (!existsSync(BUILT)) {
  console.error(`keep-assets: no ${BUILT}; was the build run?`);
  process.exit(1);
}
mkdirSync(KEPT, { recursive: true });

const now = Date.now();
let restored = 0;
let dropped = 0;
for (const name of readdirSync(KEPT)) {
  const from = join(KEPT, name);
  if (now - statSync(from).mtimeMs > KEEP_MS) {
    rmSync(from);
    dropped++;
    continue;
  }
  const to = join(BUILT, name);
  if (!existsSync(to)) {
    copyFileSync(from, to);
    restored++;
  }
}

let added = 0;
for (const name of readdirSync(BUILT)) {
  const to = join(KEPT, name);
  if (existsSync(to)) continue;
  copyFileSync(join(BUILT, name), to);
  const at = new Date(now);
  utimesSync(to, at, at);
  added++;
}

console.log(`keep-assets: ${restored} earlier files served on, ${added} new kept, ${dropped} over two weeks dropped`);
