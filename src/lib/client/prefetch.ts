/**
 * Kept pages fetched ahead, where speculation rules do not run: inside the
 * player's frame (local-player.ts turns the page into a shell and the site
 * goes on in a frame), and in browsers without them. On a short hover, or
 * as a finger lands, the link's page is fetched as a prefetch, which the
 * browser keeps for the navigation that follows.
 */

import { KEPT_PAGE_PATTERNS } from '../kept-pages';

const HOVER_MS = 80;

export function startPrefetch(): void {
  const framed = window.top !== window;
  const rules = typeof HTMLScriptElement.supports === 'function' && HTMLScriptElement.supports('speculationrules');
  if (!framed && rules) return; // The page's speculation rules do it.
  const Pattern = (globalThis as { URLPattern?: new (input: string, base: string) => { test(url: string): boolean } }).URLPattern;
  if (!Pattern) return;
  const patterns = KEPT_PAGE_PATTERNS.map((p) => new Pattern(p, location.origin));
  const done = new Set<string>([location.href]);

  const fetchAhead = (link: HTMLAnchorElement) => {
    const url = new URL(link.href, location.href);
    url.hash = '';
    if (url.origin !== location.origin || done.has(url.href) || link.target === '_blank' || link.hasAttribute('download')) return;
    if (!patterns.some((p) => p.test(url.href))) return;
    done.add(url.href);
    const hint = document.createElement('link');
    hint.rel = 'prefetch';
    hint.href = url.href;
    document.head.appendChild(hint);
  };

  const linkOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLAnchorElement>('a[href]') : null);
  let timer = 0;
  document.addEventListener(
    'pointerover',
    (event) => {
      const link = linkOf(event.target);
      clearTimeout(timer);
      if (link && event.pointerType === 'mouse') timer = window.setTimeout(() => fetchAhead(link), HOVER_MS);
    },
    { passive: true },
  );
  document.addEventListener(
    'pointerdown',
    (event) => {
      const link = linkOf(event.target);
      if (link) fetchAhead(link);
    },
    { passive: true },
  );
}
