/**
 * Picking a few from a pool so each visit brings something new, on pages
 * served from the cache: done in the browser, remembering on this device
 * when each item was last shown. Something shown today is all but ruled
 * out; it comes back into play over a fortnight. Before, only the last
 * visit's picks were held back, so two visits' worth took turns and the
 * page felt the same every time (29 Nov).
 */

const KEEP_MS = 30 * 86_400_000;
const RECOVER_MS = 14 * 86_400_000;

type Seen = Record<string, number>;

function read(name: string): Seen {
  try {
    const seen = JSON.parse(localStorage.getItem(`rotate:${name}`) ?? '{}') as Seen;
    return seen && typeof seen === 'object' && !Array.isArray(seen) ? seen : {};
  } catch {
    return {};
  }
}

/**
 * How likely an item last shown at `at` is to be shown again now: barely,
 * the same day; fully, a fortnight on; and never seen, a little more still.
 */
export function freshness(at: number | undefined, now = Date.now()): number {
  if (at === undefined) return 1.25;
  return Math.min(1, 0.02 + Math.max(0, now - at) / RECOVER_MS);
}

/**
 * Draws `count` ids from the pool, each by its weight times its freshness,
 * and remembers them as shown. Weights are the page's own sense of what
 * matters most (a stronger finding more often).
 */
export function draw(name: string, pool: { id: string; weight: number }[], count: number, now = Date.now(), random = Math.random): string[] {
  const seen = read(name);
  const left = pool.map((p) => ({ id: p.id, weight: p.weight * freshness(seen[p.id], now) }));
  const picked: string[] = [];
  while (picked.length < count && left.length) {
    let roll = random() * left.reduce((sum, p) => sum + p.weight, 0);
    const i = Math.max(0, left.findIndex((p) => (roll -= p.weight) <= 0));
    picked.push(left.splice(i, 1)[0]!.id);
  }
  for (const id of picked) seen[id] = now;
  for (const [id, at] of Object.entries(seen)) if (now - at > KEEP_MS) delete seen[id];
  try {
    localStorage.setItem(`rotate:${name}`, JSON.stringify(seen));
  } catch {}
  return picked;
}
