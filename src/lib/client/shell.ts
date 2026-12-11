/**
 * The shell: this page stays alive, hidden, and the site carries on in a
 * full-screen frame over it from the same address, so what this page is
 * doing (playing your files, uploading them) goes on whatever is opened
 * in the frame. The address and title follow the frame. Made once per tab,
 * by whichever needs it first (local-player.ts, background-uploads.ts).
 */

/** Whether this window is the top of a shell (a frame is open over it). */
export function isShell(win: Window = window): boolean {
  try {
    return Boolean(win.document.querySelector('iframe.site-frame'));
  } catch {
    return false;
  }
}

/** The shell's window above this frame, when this page is in one. */
export function shellAbove(): Window | null {
  try {
    return window.top && window.top !== window && isShell(window.top) ? window.top : null;
  } catch {
    return null;
  }
}

function isReloadKey(event: KeyboardEvent): boolean {
  return event.key === 'F5' || ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'r');
}

/**
 * This page becomes the shell: the site goes on in a frame over it, from
 * this same address, and this page's own content is hidden once the frame
 * has drawn (until then it stays, so nothing flashes).
 */
export function becomeShell(): void {
  if (window.top !== window || isShell()) return;
  const style = document.createElement('style');
  style.textContent = `
    :root[data-shell], :root[data-shell] body { overflow: hidden; height: 100%; }
    :root[data-shell] body > :not(.site-frame) { display: none !important; }
    .site-frame {
      position: fixed; z-index: 2147483000;
      top: env(safe-area-inset-top); right: env(safe-area-inset-right);
      bottom: env(safe-area-inset-bottom); left: env(safe-area-inset-left);
      width: calc(100% - env(safe-area-inset-left) - env(safe-area-inset-right));
      height: calc(100% - env(safe-area-inset-top) - env(safe-area-inset-bottom));
      border: 0; background: var(--bg, #000); visibility: hidden;
    }
    :root[data-shell] .site-frame { visibility: visible; }`;
  document.head.appendChild(style);
  const frame = document.createElement('iframe');
  frame.className = 'site-frame';
  frame.title = document.title;
  frame.src = location.href;
  // Reloading with the keys reloads the page in the frame; what the shell does carries on.
  addEventListener('keydown', (event) => {
    if (!isReloadKey(event)) return;
    event.preventDefault();
    frame.contentWindow?.location.reload();
  });
  frame.addEventListener('load', () => {
    document.documentElement.setAttribute('data-shell', '');
    // The address and title follow the frame, so a reload or a shared link lands where you are.
    try {
      const w = frame.contentWindow!;
      history.replaceState(history.state, '', w.location.pathname + w.location.search + w.location.hash);
      document.title = w.document.title;
      frame.title = w.document.title;
    } catch {}
  });
  document.body.appendChild(frame);
}
