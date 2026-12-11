/**
 * The buttons on new releases and artists to bring in (NewReleases.astro,
 * ArtistSuggestions.astro): posted in the background, the card then says
 * what happened in place of its buttons; one turned down leaves the row.
 * Without JavaScript the forms post and the page comes back.
 */

interface Answer {
  message?: string;
  error?: string;
  found?: number;
  /** From the discography import: the releases queued. */
  queued?: number | { id: string; title: string }[];
}

function told(answer: Answer): string {
  if (answer.error) return answer.error;
  if (answer.message) return answer.message;
  const n = Array.isArray(answer.queued) ? answer.queued.length : (answer.queued ?? 0);
  if (n) return `${n} ${n === 1 ? 'release' : 'releases'} on the way.`;
  // A discography with nothing that counts (DJ Capcom, 11 Dec: mixtapes and DJ mixes, none official).
  if (answer.found === 0) return 'MusicBrainz has no official albums or EPs of theirs, only mixtapes, DJ mixes or bootlegs. They won’t be suggested again.';
  return `All ${answer.found} of their albums and EPs are already here.`;
}

export function enhanceDiscover(): void {
  for (const form of document.querySelectorAll<HTMLFormElement>('form[data-discover]')) {
    if (form.dataset.ready) continue;
    form.dataset.ready = '1';
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = form.querySelector<HTMLButtonElement>('button[type=submit]');
      const box = form.closest<HTMLElement>('[data-discover-box]');
      const card = form.closest<HTMLElement>('[data-card]');
      const status = box?.querySelector<HTMLElement>('[data-status]');
      if (button) {
        button.disabled = true;
        button.dataset.label = button.textContent ?? '';
        button.textContent = 'One moment…';
      }
      let answer: Answer;
      let ok = false;
      try {
        const response = await fetch(form.action, { method: 'POST', body: new FormData(form), headers: { accept: 'application/json' } });
        answer = (await response.json().catch(() => ({ error: 'That did not work. Try again in a moment.' }))) as Answer;
        ok = response.ok && !answer.error;
      } catch {
        answer = { error: 'No connection. Try again in a moment.' };
      }
      if (button) {
        button.disabled = false;
        button.textContent = button.dataset.label ?? '';
      }
      const text = told(answer);
      if (!ok) {
        if (card) showDone(card, text, true);
        else if (status) status.textContent = text;
        return;
      }
      if (card && form.hasAttribute('data-gone')) {
        card.classList.add('leaving');
        window.setTimeout(() => card.remove(), 220);
        return;
      }
      if (card) return showDone(card, text);
      if (form.hasAttribute('data-all') && box) {
        for (const c of box.querySelectorAll<HTMLElement>('[data-card]')) showDone(c, 'On the way.');
        form.remove();
      }
      if (status) status.textContent = text;
      // A look that found something: the page again, to show it.
      if ((answer.found ?? 0) > 0) window.setTimeout(() => location.reload(), 900);
    });
  }
}

function showDone(card: HTMLElement, text: string, isError = false): void {
  const done = card.querySelector<HTMLElement>('[data-done]');
  const actions = card.querySelector<HTMLElement>('[data-actions]');
  if (!done) return;
  done.textContent = text;
  done.hidden = false;
  done.classList.toggle('error', isError);
  if (actions && !isError) actions.hidden = true;
}
