/**
 * A thin bar along the top while the next page is on its way: shown only if
 * it has not come within a moment (kept pages usually have), so a tap on a
 * page that takes a second or two (Now playing, the queue, a page rendered
 * afresh) is seen to have been taken, rather than looking missed.
 *
 * Follows ordinary navigations only: a same-site link or a form that is let
 * go (not one a script took over, like SoftForms' saves), without a new tab,
 * a download or only a #fragment.
 */

const SHOW_AFTER_MS = 150;
/** A navigation that never ends (a 204, a download): the bar goes after this. */
const GIVE_UP_MS = 15_000;

let bar: HTMLElement | null = null;
let showTimer: ReturnType<typeof setTimeout> | undefined;
let giveUpTimer: ReturnType<typeof setTimeout> | undefined;

function stop(): void {
  clearTimeout(showTimer);
  clearTimeout(giveUpTimer);
  bar?.remove();
  bar = null;
}

function begin(): void {
  stop();
  showTimer = setTimeout(() => {
    bar = document.createElement('div');
    bar.className = 'nav-progress';
    bar.setAttribute('aria-hidden', 'true');
    document.body.appendChild(bar);
    // Laid out at nothing first, so it grows from there.
    void bar.offsetWidth;
    bar.classList.add('going');
  }, SHOW_AFTER_MS);
  giveUpTimer = setTimeout(stop, GIVE_UP_MS);
}

function leadsAway(link: HTMLAnchorElement, event: MouseEvent): boolean {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  if (link.target && link.target !== '_self') return false;
  if (link.hasAttribute('download')) return false;
  const to = new URL(link.href, location.href);
  if (to.origin !== location.origin) return false;
  // Only a fragment of this page: no navigation.
  if (to.pathname === location.pathname && to.search === location.search && to.hash) return false;
  return true;
}

export function startNavProgress(): void {
  document.addEventListener('click', (event) => {
    const link = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!link || !leadsAway(link, event)) return;
    // After every other handler has had its say: one that took the click over means no navigation.
    setTimeout(() => {
      if (!event.defaultPrevented) begin();
    }, 0);
  });
  document.addEventListener('submit', (event) => {
    setTimeout(() => {
      if (!event.defaultPrevented) begin();
    }, 0);
  });
  // Back to this page from the browser's memory, or leaving it: no bar left behind.
  addEventListener('pageshow', stop);
  addEventListener('pagehide', stop);
}
