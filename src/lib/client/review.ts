/**
 * The review queue in the browser (/manage/review), made quick to work
 * through (12 Dec, Cillian: "make it so easy and actually fun"):
 *
 * - An answer waits five seconds before it is sent, with Undo; leaving the
 *   page sends what is waiting at once.
 * - Today's answers are listed (kept on this device), the waiting ones
 *   with their own Undo.
 * - Keys: 1, 2, 3 answer the card at the top, S skips, A and B play, U undoes.
 * - On a phone a card swipes: right for one, left for different.
 * - The two covers are compared by eye's proxy, a difference hash drawn
 *   in the browser: same cover, alike, or different.
 * - Two songs show their first lines (LRCLIB, as Now playing does).
 * - Play A then Play B carries on at the same moment of the other.
 * - Narrowed to one artist and cleared: a finish, and the next artist.
 * - More cards load in place; "Answer the N sure ones" takes each one's
 *   suggestion.
 */

import { CHANNEL, startLocal, type LocalMessage } from './local-player';

/** also: other items the answer settled (the song's other copies, merged with it), comma-separated. */
type Reply = { ok: boolean; error?: string; merged?: string; left?: string; also?: string };

export async function postForm(form: HTMLFormElement, intent: string): Promise<Reply> {
  const body = new FormData(form);
  body.set('intent', intent);
  const response = await fetch(form.action, { method: 'POST', body, headers: { Accept: 'application/json' } });
  return (await response.json()) as Reply;
}

/** What each answer did, said briefly as the card goes. */
const SAID: Record<string, string> = {
  same: 'Merged',
  same_identical: 'Made one',
  link_work: 'Linked as versions',
  dismiss: 'Kept apart',
  skip: 'Skipped',
  refetch_art: 'Looked again',
  pick_cover: 'Cover kept',
};

/** A word now and then, as the count goes up. */
const CHEERS: Record<number, string> = {
  5: 'Five down.',
  10: 'Ten. Nicely done.',
  25: 'Twenty-five today.',
  50: 'Fifty. The library thanks you.',
  100: 'A hundred today!',
  250: 'Two hundred and fifty. Legendary.',
};

/** Children added (the Workers types give append another meaning). */
function put(parent: Node, ...kids: (Node | string)[]): void {
  for (const k of kids) parent.appendChild(typeof k === 'string' ? document.createTextNode(k) : k);
}

const UNDO_MS = 5000;

interface Logged {
  id: string;
  title: string;
  intent: string;
  at: number;
}

interface Pending {
  card: HTMLElement;
  form: HTMLFormElement;
  intent: string;
  timer: number;
  logged: Logged;
  counted: boolean;
}

// ---------------------------------------------------------------------------
// Covers: a difference hash of each, drawn small in grey.

/** 64 bits as a string of 0s and 1s: each pixel brighter than its right-hand neighbour. */
export function differenceHash(grey: ArrayLike<number>, width = 9, height = 8): string {
  let bits = '';
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width - 1; x++) bits += grey[y * width + x]! > grey[y * width + x + 1]! ? '1' : '0';
  }
  return bits;
}

export function hamming(a: string, b: string): number {
  let n = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) n++;
  return n + Math.abs(a.length - b.length);
}

/** Same cover (a re-encode, a resize), alike (a crop, a tint, a sticker), or different. */
export function coverLikeness(distance: number): 'same' | 'alike' | 'different' {
  return distance <= 5 ? 'same' : distance <= 14 ? 'alike' : 'different';
}

async function hashImage(img: HTMLImageElement): Promise<string | null> {
  if (!img.complete) await new Promise((resolve) => img.addEventListener('load', resolve, { once: true }));
  if (!img.naturalWidth) return null;
  const canvas = document.createElement('canvas');
  canvas.width = 9;
  canvas.height = 8;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  try {
    ctx.drawImage(img, 0, 0, 9, 8);
    const data = ctx.getImageData(0, 0, 9, 8).data;
    const grey: number[] = [];
    for (let i = 0; i < data.length; i += 4) grey.push(0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!);
    return differenceHash(grey);
  } catch {
    return null; // A picture from elsewhere that will not be read.
  }
}

// ---------------------------------------------------------------------------
// Lyrics: the first lines of each, from LRCLIB.

/** The first few sung lines, without section marks ("[Chorus]"). */
export function firstLines(lyrics: string, n = 2): string[] {
  return lyrics
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^\[.*\]$/.test(l) && !/^\(.*\)$/.test(l))
    .slice(0, n);
}

const lineKey = (lines: string[]) => lines.join(' ').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

async function lyricsOf(title: string, artist: string, lengthMs: number | null): Promise<{ lines: string[]; instrumental: boolean } | null> {
  const params = new URLSearchParams({ track_name: title, artist_name: artist });
  if (lengthMs) params.set('duration', String(Math.round(lengthMs / 1000)));
  try {
    let res = await fetch(`https://lrclib.net/api/get?${params}`);
    let found = res.ok ? ((await res.json()) as { plainLyrics?: string | null; instrumental?: boolean }) : null;
    if (!found) {
      res = await fetch(`https://lrclib.net/api/search?${new URLSearchParams({ track_name: title, artist_name: artist })}`);
      const all = res.ok ? ((await res.json()) as { plainLyrics?: string | null; instrumental?: boolean }[]) : [];
      found = all.find((x) => x.plainLyrics || x.instrumental) ?? null;
    }
    if (!found) return null;
    return { lines: firstLines(found.plainLyrics ?? '', 3), instrumental: Boolean(found.instrumental) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------

export function wireReview(): void {
  const list = document.querySelector<HTMLElement>('[data-items]');
  if (!list) return;
  const toast = document.querySelector<HTMLElement>('[data-toast]');
  const progress = document.querySelector<HTMLElement>('[data-progress]');
  const todayBox = document.querySelector<HTMLElement>('[data-today]');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const narrowedTo = new URL(location.href).searchParams.get('artist');

  // ---- Toast, with an Undo when there is something to undo.
  let toastTimer = 0;
  const say = (text: string, tone: 'ok' | 'error' = 'ok', undo?: () => void) => {
    if (!toast) return;
    toast.replaceChildren(text);
    if (undo) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'toast-undo';
      button.textContent = 'Undo';
      button.addEventListener('click', () => {
        undo();
        toast.classList.remove('shown');
      });
      put(toast, ' ', button);
    }
    toast.dataset.tone = tone;
    toast.classList.add('shown');
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toast.classList.remove('shown'), tone === 'error' ? 6000 : undo ? UNDO_MS : 2200);
  };

  // ---- Today's count and log, kept on this device.
  const day = new Date().toISOString().slice(0, 10);
  const countKey = `review-done:${day}`;
  const logKey = `review-log:${day}`;
  let doneToday = Number(localStorage.getItem(countKey) ?? 0);
  let log: Logged[] = JSON.parse(localStorage.getItem(logKey) ?? '[]') as Logged[];
  let left = Number(progress?.dataset.left ?? 0);
  const startLeft = left + doneToday;
  const tab = document.querySelector<HTMLElement>('.kinds a[aria-current="page"] .n');
  const keep = () => {
    localStorage.setItem(countKey, String(doneToday));
    localStorage.setItem(logKey, JSON.stringify(log.slice(-300)));
  };
  const showProgress = () => {
    if (!progress) return;
    progress.querySelector('[data-progress-left]')!.textContent = left.toLocaleString('en-GB');
    const done = progress.querySelector<HTMLElement>('[data-progress-done]')!;
    done.hidden = doneToday === 0;
    progress.querySelector('[data-progress-done-n]')!.textContent = doneToday.toLocaleString('en-GB');
    progress.querySelector<HTMLElement>('[data-progress-bar]')!.style.width = `${startLeft ? Math.min(100, (doneToday / startLeft) * 100) : 0}%`;
  };
  const count = (by: 1 | -1) => {
    doneToday = Math.max(0, doneToday + by);
    left = Math.max(0, left - by);
    if (tab) tab.textContent = String(Math.max(0, Number(tab.textContent) - by));
    keep();
    showProgress();
  };

  // ---- Answers wait before they are sent.
  const pending = new Map<string, Pending>();
  const answered = new Set<string>();

  const showToday = () => {
    if (!todayBox) return;
    const items = [...log].reverse();
    todayBox.hidden = items.length === 0;
    todayBox.querySelector('[data-today-n]')!.textContent = String(items.length);
    const ol = todayBox.querySelector('ol')!;
    ol.replaceChildren(
      ...items.slice(0, 60).map((l) => {
        const li = document.createElement('li');
        const what = document.createElement('span');
        what.className = `said said--${l.intent}`;
        what.textContent = SAID[l.intent] ?? l.intent;
        const title = document.createElement('span');
        title.className = 'what';
        title.textContent = l.title;
        put(li, what, title);
        const waiting = pending.get(l.id);
        if (waiting && waiting.logged === l) {
          const undo = document.createElement('button');
          undo.type = 'button';
          undo.className = 'button button--small';
          undo.textContent = 'Undo';
          undo.addEventListener('click', () => cancel(l.id));
          put(li, undo);
        }
        return li;
      }),
    );
  };

  const current = () => [...list.children].find((c) => !(c as HTMLElement).hidden) as HTMLElement | undefined;
  const markCurrent = () => {
    const now = current();
    for (const card of list.children) card.classList.toggle('current', card === now);
    if (now) void enrich(now);
  };

  const send = async (id: string, beacon = false) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    if (beacon) {
      const body = new FormData(p.form);
      body.set('intent', p.intent);
      navigator.sendBeacon(p.form.action, body);
      p.card.remove();
      return;
    }
    let result: Reply;
    try {
      result = await postForm(p.form, p.intent);
    } catch {
      result = { ok: false, error: 'Could not reach the site.' };
    }
    if (result.ok) {
      p.card.remove();
      // Its other copies went with it: their cards too, so the same song is not asked again.
      const also = (result.also ?? '').split(',').filter(Boolean);
      for (const other of also) document.getElementById(`a-${other}`)?.remove();
      if (also.length) say(`${p.logged.title}: ${also.length} more ${also.length === 1 ? 'copy' : 'copies'} merged with it.`);
      markCurrent();
    } else {
      // Back it comes, at the top, with what went wrong.
      answered.delete(p.card.id);
      log = log.filter((l) => l !== p.logged);
      if (p.counted) count(-1);
      p.card.hidden = false;
      p.card.classList.remove('leaving', 'leaving--one', 'leaving--apart', 'leaving--skip');
      for (const b of p.form.querySelectorAll('button')) b.disabled = false;
      list.insertBefore(p.card, list.firstChild);
      markCurrent();
      say(`${result.error ?? 'That did not work.'} ${p.logged.title} is back.`, 'error');
    }
    showToday();
  };

  const cancel = (id: string) => {
    const p = pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(id);
    answered.delete(id);
    log = log.filter((l) => l !== p.logged);
    if (p.counted) count(-1);
    keep();
    p.card.hidden = false;
    p.card.classList.remove('leaving', 'leaving--one', 'leaving--apart', 'leaving--skip');
    p.card.style.transform = '';
    for (const b of p.form.querySelectorAll('button')) b.disabled = false;
    list.insertBefore(p.card, list.firstChild);
    markCurrent();
    p.card.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
    showToday();
  };

  const undoLast = () => {
    const last = [...pending.keys()].at(-1);
    if (last) {
      cancel(last);
      say('Undone.');
    }
  };

  // Leaving the page sends everything waiting, there and then.
  const flush = () => {
    for (const id of [...pending.keys()]) void send(id, true);
  };
  addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && flush());

  // More cards in place of a reload: the page again, less what is already here or answered.
  let loading: Promise<void> | null = null;
  const loadMore = () =>
    (loading ??= (async () => {
      try {
        const html = await (await fetch(location.href, { headers: { accept: 'text/html' } })).text();
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const here = new Set([...list.children].map((c) => c.id));
        for (const card of doc.querySelectorAll<HTMLElement>('[data-items] > li')) {
          if (here.has(card.id) || answered.has(card.id)) continue;
          list.appendChild(document.importNode(card, true));
        }
        markCurrent();
      } finally {
        loading = null;
      }
    })());

  const finished = () => {
    if (current() || loading) return;
    if (!narrowedTo) {
      if (pending.size === 0) location.reload();
      else window.setTimeout(finished, UNDO_MS + 500);
      return;
    }
    // One artist cleared: a finish, and the next ones to take on.
    const chips = [...document.querySelectorAll<HTMLAnchorElement>('.pills a')].filter((a) => !a.getAttribute('aria-current') && a.querySelector('.n'));
    const name = document.querySelector('.pills a[aria-current="true"]')?.childNodes[0]?.textContent?.trim() ?? 'This artist';
    const panel = document.createElement('li');
    panel.className = 'finish';
    const h = document.createElement('p');
    h.className = 'finish-head';
    h.textContent = `${name}: all clear.`;
    const next = document.createElement('p');
    next.className = 'muted';
    next.textContent = chips.length ? 'Next up:' : 'Nothing else waiting here.';
    const row = document.createElement('div');
    row.className = 'finish-next';
    for (const chip of chips.slice(0, 6)) {
      const a = document.createElement('a');
      a.className = 'button';
      a.href = chip.href;
      a.textContent = chip.textContent?.replace(/\s+/g, ' ').trim() ?? '';
      put(row, a);
    }
    put(panel, h, next, row);
    put(list, panel);
  };

  const answer = (form: HTMLFormElement, intent: string, { quiet = false } = {}): Pending | null => {
    const card = form.closest('li') as HTMLElement | null;
    if (!card || pending.has(card.id)) return null;
    for (const b of form.querySelectorAll('button')) b.disabled = true;
    const logged: Logged = { id: card.id, title: card.dataset.title ?? 'that one', intent, at: Date.now() };
    const counted = intent !== 'skip';
    const p: Pending = { card, form, intent, logged, counted, timer: 0 };
    pending.set(card.id, p);
    answered.add(card.id);
    if (counted) {
      log.push(logged);
      count(1);
    }
    p.timer = window.setTimeout(() => void send(card.id), UNDO_MS);
    if (!quiet) {
      const cheer = counted ? CHEERS[doneToday] : undefined;
      say(cheer ?? `${SAID[intent] ?? 'Done'}: ${logged.title}.`, 'ok', () => cancel(card.id));
    }

    // Away it goes: kept together up, kept apart aside, skipped down.
    const go = () => {
      card.hidden = true;
      // Skipped cards go to the back of the line here too.
      markCurrent();
      const next = current();
      if (next && !quiet) {
        next.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
        next.querySelector<HTMLButtonElement>('.button--primary, button')?.focus({ preventScroll: true });
      }
      if ([...list.children].filter((c) => !(c as HTMLElement).hidden).length <= 3) void loadMore().then(finished);
    };
    if (reduced) go();
    else {
      card.classList.add('leaving', `leaving--${intent === 'dismiss' ? 'apart' : intent === 'skip' ? 'skip' : 'one'}`);
      window.setTimeout(go, 220);
    }
    showToday();
    return p;
  };

  // ---- One listener for every card, those loaded later too.
  list.addEventListener('submit', (event) => {
    const form = event.target as HTMLFormElement;
    if (!form.matches('[data-row]')) return;
    event.preventDefault();
    answer(form, (event.submitter as HTMLButtonElement | null)?.value ?? 'skip');
  });

  // ---- Every sure card answered with its suggestion, one Undo for the lot.
  const sureAll = document.querySelector<HTMLElement>('[data-sure-all]');
  const sureCards = () => [...list.querySelectorAll<HTMLElement>(':scope > li[data-sure]:not([hidden])')];
  const showSure = () => {
    if (!sureAll) return;
    const n = sureCards().length;
    sureAll.hidden = n === 0;
    sureAll.querySelector('[data-sure-n]')!.textContent = String(n);
  };
  showSure();
  new MutationObserver(showSure).observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  sureAll?.querySelector('button')?.addEventListener('click', () => {
    const done: Pending[] = [];
    for (const card of sureCards()) {
      const form = card.querySelector<HTMLFormElement>('[data-row]');
      const p = form && answer(form, card.dataset.sure!, { quiet: true });
      if (p) done.push(p);
    }
    if (done.length) say(`Answered ${done.length} sure ones.`, 'ok', () => done.forEach((p) => cancel(p.card.id)));
  });

  // ---- Keys answer the card at the top.
  document.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
    if ((event.target as HTMLElement).closest('input, textarea, select, [contenteditable]')) return;
    const key = event.key.toLowerCase();
    if (key === 'u') {
      event.preventDefault();
      undoLast();
      return;
    }
    const card = current();
    const form = card?.querySelector<HTMLFormElement>('[data-row]');
    if (!card || !form) return;
    if (key === 'a' || key === 'b') {
      const play = card.querySelector<HTMLAnchorElement>(`[data-play-side="${key}"]`);
      if (play) {
        event.preventDefault();
        play.click();
      }
      return;
    }
    const choices = [...form.querySelectorAll<HTMLElement>('button:not([value="skip"]), a.button')];
    const button = key === 's' ? form.querySelector<HTMLButtonElement>('button[value="skip"]') : /^[1-9]$/.test(key) ? choices[Number(key) - 1] : undefined;
    if (!button || (button as HTMLButtonElement).disabled) return;
    event.preventDefault();
    if (button instanceof HTMLButtonElement) answer(form, button.value);
    else button.click();
  });

  // ---- Swipe on a phone: right for one, left for different.
  let drag: { card: HTMLElement; x: number; y: number; dx: number; on: boolean; id: number } | null = null;
  const swipeIntent = (card: HTMLElement, right: boolean) => {
    const form = card.querySelector<HTMLFormElement>('[data-row]');
    const values = [...(form?.querySelectorAll<HTMLButtonElement>('button[value]') ?? [])].map((b) => b.value);
    if (!right) return values.includes('dismiss') ? 'dismiss' : null;
    const sure = card.dataset.sure;
    if (sure && sure !== 'dismiss') return sure;
    return values.find((v) => v !== 'dismiss' && v !== 'skip') ?? null;
  };
  list.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'touch') return;
    const card = (event.target as HTMLElement).closest<HTMLElement>('li.pair');
    if (!card || (event.target as HTMLElement).closest('a, button, .table-wrap, details')) return;
    drag = { card, x: event.clientX, y: event.clientY, dx: 0, on: false, id: event.pointerId };
  });
  list.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.on) {
      if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) {
        drag = null; // A scroll, not a swipe.
        return;
      }
      if (Math.abs(dx) < 12) return;
      drag.on = true;
      drag.card.classList.add('dragging');
    }
    drag.dx = dx;
    drag.card.style.transform = `translateX(${dx}px) rotate(${dx / 40}deg)`;
    const right = dx > 0;
    const intent = swipeIntent(drag.card, right);
    drag.card.dataset.swipe = intent ? (right ? 'one' : 'apart') : '';
    drag.card.style.setProperty('--swipe', String(Math.min(1, Math.abs(dx) / (drag.card.offsetWidth * 0.35))));
    drag.card.dataset.swipeLabel = intent ? SAID[intent] ?? '' : '';
  });
  const endDrag = () => {
    if (!drag) return;
    const { card, dx, on } = drag;
    drag = null;
    if (!on) return;
    card.classList.remove('dragging');
    delete card.dataset.swipe;
    card.style.removeProperty('--swipe');
    const intent = swipeIntent(card, dx > 0);
    const form = card.querySelector<HTMLFormElement>('[data-row]');
    if (Math.abs(dx) > card.offsetWidth * 0.35 && intent && form) {
      card.style.transform = '';
      answer(form, intent);
    } else card.style.transform = '';
  };
  list.addEventListener('pointerup', endDrag);
  list.addEventListener('pointercancel', endDrag);

  // ---- Play A, then B at the same moment.
  let playing: { recordingId: string; positionMs: number; playing: boolean; at: number } | null = null;
  const channel = new BroadcastChannel(CHANNEL);
  channel.addEventListener('message', (event: MessageEvent<LocalMessage>) => {
    const m = event.data;
    if (m.type === 'state') playing = { recordingId: m.state.recordingId, positionMs: m.state.positionMs, playing: m.state.playing, at: Date.now() };
    if (m.type === 'stopped') playing = null;
  });
  channel.postMessage({ type: 'hello' } satisfies LocalMessage);
  list.addEventListener('click', (event) => {
    const link = (event.target as HTMLElement).closest<HTMLAnchorElement>('a[data-play-side]');
    if (!link || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const card = link.closest<HTMLElement>('li')!;
    const other = card.querySelector<HTMLAnchorElement>(`a[data-play-side="${link.dataset.playSide === 'a' ? 'b' : 'a'}"]`);
    const params = new URL(link.href, location.href).searchParams;
    const target = params.get('song');
    const otherSong = other ? new URL(other.href, location.href).searchParams.get('song') : null;
    // Where the other one is now, if it is playing: B starts there.
    const from = playing && playing.playing && otherSong && playing.recordingId === otherSong ? playing.positionMs + (Date.now() - playing.at) : 0;
    flush();
    void startLocal(params).then((ok) => {
      if (!ok) {
        say('Nothing to play for that one: no file, and not on Spotify.', 'error');
        return;
      }
      for (const l of card.querySelectorAll('[data-play-side]')) l.classList.toggle('on', l === link);
      if (!from || !target) return;
      // Once the player says it holds this song, on to the same moment.
      const started = Date.now();
      const seek = () => {
        if (playing?.recordingId === target) channel.postMessage({ type: 'command', cmd: 'seek', ms: from + (Date.now() - started) } satisfies LocalMessage);
        else if (Date.now() - started < 5000) window.setTimeout(seek, 200);
      };
      window.setTimeout(seek, 200);
    });
  }, true);

  // ---- What only the browser can add, for the card at the top (and the next).
  const enriched = new WeakSet<HTMLElement>();
  const addReason = (card: HTMLElement, text: string, sign: 'same' | 'differs') => {
    const reasons = card.querySelector<HTMLElement>('.reasons');
    if (!reasons) return;
    const li = document.createElement('li');
    li.className = `${sign} added`;
    const mark = document.createElement('span');
    mark.className = 'mark';
    mark.setAttribute('aria-hidden', 'true');
    mark.textContent = sign === 'same' ? '✓' : '✗';
    const hidden = document.createElement('span');
    hidden.className = 'visually-hidden';
    hidden.textContent = sign === 'same' ? 'Alike: ' : 'Differs: ';
    put(li, mark, hidden, text);
    // Scoped styles reach elements made here through the card's own attribute.
    const scope = [...(reasons.firstElementChild?.attributes ?? [])].find((a) => a.name.startsWith('data-astro-cid'));
    if (scope) {
      li.setAttribute(scope.name, '');
      mark.setAttribute(scope.name, '');
    }
    put(reasons, li);
  };

  // Covers to choose from, for an album with none: each source's, a tap to keep one.
  async function coverPicks(card: HTMLElement, box: HTMLElement): Promise<void> {
    const status = box.querySelector<HTMLElement>('[data-cover-status]')!;
    const tiles = box.querySelector<HTMLElement>('[data-cover-tiles]')!;
    const form = card.querySelector<HTMLFormElement>('[data-row]');
    let options: { source: string; name: string; preview: string }[] = [];
    try {
      const res = await fetch(`/api/write/review-covers?anomaly=${encodeURIComponent(box.dataset.coverPicks!)}`);
      options = res.ok ? ((await res.json()) as { options: typeof options }).options : [];
    } catch {
      options = [];
    }
    status.textContent = options.length
      ? `${options.length} ${options.length === 1 ? 'cover' : 'covers'} found. Tap the right one to keep it.`
      : 'None of Cover Art Archive, Apple Music, Spotify, Deezer or Genius has one.';
    for (const o of options) {
      const button = document.createElement('button');
      button.type = 'button';
      const img = document.createElement('img');
      img.src = o.preview;
      img.alt = `${o.name}’s cover`;
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      const name = document.createElement('span');
      name.textContent = o.name;
      put(button, img, name);
      // Sizes known once loaded: a small one is worth knowing about.
      img.addEventListener('load', () => {
        if (img.naturalWidth && img.naturalWidth < 300) name.textContent = `${o.name} · small`;
      });
      button.addEventListener('click', () => {
        if (!form) return;
        form.querySelector<HTMLInputElement>('input[name="source"]')!.value = o.source;
        answer(form, 'pick_cover');
      });
      put(tiles, button);
    }
  }

  async function enrich(card: HTMLElement): Promise<void> {
    if (enriched.has(card)) return;
    const picks = card.querySelector<HTMLElement>('[data-cover-picks]');
    if (picks) {
      enriched.add(card);
      await coverPicks(card, picks);
      return;
    }
    if (!card.matches('[data-pair]')) return;
    enriched.add(card);
    const sides = [...card.querySelectorAll<HTMLElement>('[data-side]')];
    if (sides.length !== 2) return;
    // Covers, where both have one.
    const images = sides.map((s) => s.querySelector<HTMLImageElement>('.art img'));
    if (images[0] && images[1]) {
      const [x, y] = await Promise.all(images.map((img) => hashImage(img!)));
      if (x && y) {
        const like = coverLikeness(hamming(x, y));
        const what = card.dataset.entity === 'artist' ? 'photo' : 'cover';
        addReason(
          card,
          like === 'same' ? `The same ${what}` : like === 'alike' ? `${what === 'photo' ? 'Photos' : 'Covers'} alike, not the same` : `Different ${what}s`,
          like === 'different' ? 'differs' : 'same',
        );
      }
    }
    // Lyrics, for two songs.
    if (card.dataset.entity !== 'recording') return;
    const found = await Promise.all(sides.map((s) => lyricsOf(s.dataset.title ?? '', s.dataset.artist ?? '', Number(s.dataset.ms) || null)));
    const box = card.querySelector<HTMLElement>('[data-lyrics]');
    if (!box || found.every((f) => !f)) return;
    box.hidden = false;
    found.forEach((f, i) => {
      const cell = box.querySelectorAll<HTMLElement>('[data-lyrics-side]')[i]!;
      cell.textContent = !f ? 'Not found' : f.instrumental ? 'Instrumental' : f.lines.join('\n') || 'No words';
      cell.classList.toggle('muted', !f || f.instrumental || !f.lines.length);
    });
    const [a, b] = found;
    if (a && b) {
      if (a.instrumental !== b.instrumental) addReason(card, 'One is instrumental', 'differs');
      else if (a.lines.length && b.lines.length) {
        const same = lineKey(a.lines.slice(0, 2)) === lineKey(b.lines.slice(0, 2));
        addReason(card, same ? 'The same first lines' : 'Different first lines', same ? 'same' : 'differs');
      }
    }
  }

  markCurrent();
  // The one after the top too, so it is ready when its turn comes.
  const second = [...list.children][1] as HTMLElement | undefined;
  if (second) void enrich(second);
  showProgress();
  showToday();
}
