/**
 * The track sheet on Edit album (TrackGrid.astro), in the browser: every
 * track a row of cells edited in place (title, kind, its own genres),
 * saved as you go in small batches, with undo; rows ticked (shift-click for
 * a run) take one action at once: a genre added or taken off, a kind, a
 * credit. Keys work as in a spreadsheet: Enter saves and moves down, the
 * arrows move between rows, Escape puts a cell back, Ctrl+D fills from the
 * row above, Ctrl+Z undoes. Pasting lines into a column fills down it.
 * The state lives in SheetModel (sheet-model.ts); this draws and listens.
 */

import type { SheetTrack } from '../album-tracks';
import { genreKey, isList, MAX_GENRES, parseGenreList } from '../genre-list';
import { pastedLines, rangeOf, SheetModel, type Change, type Field } from './sheet-model';

export interface GridInit {
  album: string;
  tracks: SheetTrack[];
  albumGenres: string[];
  genreNames: string[];
  roles: { id: string; label: string; group: string }[];
  discs: number;
}

type Attrs = Record<string, string | boolean | undefined | null>;

/** A small element maker: attributes, then children. */
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: (Node | string | null | false)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = String(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c !== null && c !== false) el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  return el;
}

const KIND_LABEL: Record<SheetTrack['kind'], string> = { song: 'Song', interlude: 'Interlude', skit: 'Skit' };
const SAVE_AFTER_MS = 700;

interface RowParts {
  row: HTMLElement;
  check: HTMLInputElement;
  title: HTMLInputElement;
  kind: HTMLSelectElement;
  genreCell: HTMLElement;
  chips: HTMLElement;
  inherit: HTMLElement;
  entry: HTMLInputElement;
  credits: HTMLElement;
}

export function mountTrackGrid(root: HTMLElement, init: GridInit): void {
  const model = new SheetModel(init.tracks);
  let albumGenres = init.albumGenres;
  const names = init.genreNames;
  const parts = new Map<string, RowParts>();
  const ticked = new Set<string>();
  let anchor: string | null = null;
  let inFlight = false;
  let timer: number | undefined;
  let failure: string | null = null;
  let note: string | null = null;
  let noteTimer: number | undefined;
  const dirty = new Set<string>(); // "track field" cells not yet confirmed

  const label = (id: string) => {
    const t = model.tracks.get(id)!;
    return `${t.position}. ${t.title}`;
  };

  // ── Toolbar: quick ticks, status, undo ──────────────────────────────
  const status = h('span', { class: 'tg-status', role: 'status', 'aria-live': 'polite' });
  const retry = h('button', { type: 'button', class: 'tg-link', hidden: true }, 'Try again');
  const undoButton = h('button', { type: 'button', class: 'button small tg-undo', disabled: true, title: 'Undo (Ctrl+Z)' }, 'Undo');
  const pick = (text: string, choose: (t: SheetTrack) => boolean) => {
    const b = h('button', { type: 'button', class: 'tg-link' }, text);
    b.addEventListener('click', () => setTicked(model.order.filter((id) => choose(model.tracks.get(id)!))));
    return b;
  };
  const toolbar = h(
    'div',
    { class: 'tg-toolbar' },
    h(
      'p',
      { class: 'tg-picks' },
      h('span', { class: 'tg-muted' }, 'Tick'),
      pick('all', () => true),
      pick('none', () => false),
      pick('no genres of their own', (t) => t.genres.length === 0),
      pick('no writer', (t) => t.writers.length === 0),
    ),
    h('p', { class: 'tg-state' }, status, retry, undoButton),
  );
  retry.addEventListener('click', () => flush());
  undoButton.addEventListener('click', () => undo());

  // ── The table ───────────────────────────────────────────────────────
  const all = h('input', { type: 'checkbox', 'aria-label': 'Tick every track' });
  const head = h(
    'div',
    { class: 'tg-row tg-head', role: 'row' },
    h('span', { role: 'columnheader', class: 'tg-c-check' }, all),
    h('span', { role: 'columnheader', class: 'tg-c-pos' }, h('span', { class: 'visually-hidden' }, 'Number'), '#'),
    h('span', { role: 'columnheader', class: 'tg-c-title' }, 'Title'),
    h('span', { role: 'columnheader', class: 'tg-c-kind' }, 'Kind'),
    h('span', { role: 'columnheader', class: 'tg-c-genres' }, 'Genres'),
    h('span', { role: 'columnheader', class: 'tg-c-credits' }, 'Written and produced by'),
  );
  const table = h('div', { class: 'tg-table', role: 'table', 'aria-label': 'Tracks' }, head);
  all.addEventListener('change', () => setTicked(all.checked ? model.order : []));

  let lastGroup = '';
  for (const id of model.order) {
    const t = model.tracks.get(id)!;
    const group = t.standard ? (init.discs > 1 ? `Disc ${t.disc}` : '') : 'Only on other editions';
    if (group && group !== lastGroup) table.appendChild(h('div', { class: 'tg-sep', role: 'row' }, h('span', { role: 'cell' }, group)));
    lastGroup = group;
    table.appendChild(makeRow(t));
  }

  // ── Action bar, for ticked rows ─────────────────────────────────────
  const count = h('strong', { class: 'tg-count' });
  const clear = h('button', { type: 'button', class: 'tg-link' }, 'Clear');
  clear.addEventListener('click', () => setTicked([]));
  const addGenre = h('input', { class: 'input tg-bar-input', placeholder: 'Add a genre', 'aria-label': 'Add a genre to the ticked tracks', autocomplete: 'off', 'data-1p-ignore': true, 'data-lpignore': 'true' });
  const removeGenre = h('select', { class: 'input tg-bar-select', 'aria-label': 'Take a genre off the ticked tracks' });
  const kinds = h('span', { class: 'tg-kinds', role: 'group', 'aria-label': 'Kind for the ticked tracks' });
  for (const k of ['song', 'interlude', 'skit'] as const) {
    const b = h('button', { type: 'button', class: 'button small' }, KIND_LABEL[k]);
    b.addEventListener('click', () => {
      const made = change([...ticked].map((track) => ({ track, field: 'kind' as const, value: k })));
      say(made.length ? `${made.length} ${made.length === 1 ? 'track is' : 'tracks are'} now ${k === 'song' ? 'songs' : `${k}s`}.` : 'Nothing to change.');
    });
    kinds.appendChild(b);
  }
  const role = h('select', { class: 'input tg-bar-select', 'aria-label': 'Credit role' });
  const groups = new Map<string, HTMLOptGroupElement>();
  for (const r of init.roles) {
    let g = groups.get(r.group);
    if (!g) groups.set(r.group, (g = h('optgroup', { label: r.group })));
    g.appendChild(h('option', { value: r.id, selected: r.id === 'writer' }, r.label));
  }
  for (const g of groups.values()) role.appendChild(g);
  const who = h('input', { class: 'input tg-bar-input', placeholder: 'Who', 'aria-label': 'Who to credit', list: document.getElementById('artist-list') ? 'artist-list' : undefined, 'data-artist-names': true, autocomplete: 'off', 'data-1p-ignore': true, 'data-lpignore': 'true' });
  const creditAdd = h('button', { type: 'button', class: 'button small button--primary' }, 'Add');
  const creditRemove = h('button', { type: 'button', class: 'button small' }, 'Take off');
  creditAdd.addEventListener('click', () => credit('add'));
  creditRemove.addEventListener('click', () => credit('remove'));
  // On a phone one group shows at a time, chosen by these; on a wide screen all show and these hide.
  const tabs = h('span', { class: 'tg-bar-tabs', role: 'group', 'aria-label': 'What to change' });
  const bar = h(
    'div',
    { class: 'tg-bar', role: 'region', 'aria-label': 'Change the ticked tracks', hidden: true, 'data-show': 'genres' },
    h('p', { class: 'tg-bar-head' }, count, clear, tabs),
    h('div', { class: 'tg-bar-group', 'data-group': 'genres' }, h('span', { class: 'tg-bar-label' }, 'Genres'), addGenre, removeGenre),
    h('div', { class: 'tg-bar-group', 'data-group': 'kind' }, h('span', { class: 'tg-bar-label' }, 'Kind'), kinds),
    h('div', { class: 'tg-bar-group', 'data-group': 'credit' }, h('span', { class: 'tg-bar-label' }, 'Credit'), role, who, creditAdd, creditRemove),
  );
  for (const [key, text] of [['genres', 'Genres'], ['kind', 'Kind'], ['credit', 'Credit']] as const) {
    const b = h('button', { type: 'button', class: 'tg-tab', 'aria-pressed': key === 'genres' ? 'true' : 'false' }, text);
    b.addEventListener('click', () => {
      bar.dataset.show = key;
      for (const t of tabs.querySelectorAll('button')) t.setAttribute('aria-pressed', String(t === b));
    });
    tabs.appendChild(b);
  }
  removeGenre.addEventListener('change', () => {
    const name = removeGenre.value;
    if (!name) return;
    const made = change(
      [...ticked].map((track) => ({ track, field: 'genres' as const, value: (model.get(track, 'genres') as string[]).filter((g) => g !== name) })),
    );
    say(`${name} taken off ${made.length} ${made.length === 1 ? 'track' : 'tracks'}.`);
    removeGenre.value = '';
  });
  const addToTicked = (text: string) => {
    const wanted = parseGenreList(text, names);
    if (!wanted.length || !ticked.size) return;
    const made = change([...ticked].map((track) => ({ track, field: 'genres' as const, value: merge(model.get(track, 'genres') as string[], wanted) })));
    say(`${wanted.join(', ')} added to ${made.length} ${made.length === 1 ? 'track' : 'tracks'}.`);
    addGenre.value = '';
  };
  attachSuggest(addGenre, () => [], (name) => addToTicked(name));
  addGenre.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !suggest.open && addGenre.value.trim()) {
      e.preventDefault();
      addToTicked(addGenre.value);
    }
  });

  const keys = h(
    'p',
    { class: 'tg-keys tg-muted' },
    h('kbd', {}, 'Enter'),
    ' saves and moves down · ',
    h('kbd', {}, '↑'),
    h('kbd', {}, '↓'),
    ' between tracks · ',
    h('kbd', {}, 'Ctrl'),
    h('kbd', {}, 'D'),
    ' copies from the track above · paste lines to fill down',
  );

  root.replaceChildren(toolbar, table, keys, bar);
  root.classList.add('tg');
  refreshStatus();

  // ── Rows ────────────────────────────────────────────────────────────
  function makeRow(t: SheetTrack): HTMLElement {
    const id = t.id;
    const check = h('input', { type: 'checkbox', 'aria-label': `Tick ${t.title}` });
    const title = h('input', { class: 'tg-input tg-title', value: t.title, 'aria-label': `Title of track ${t.position}`, spellcheck: 'false', autocomplete: 'off', 'data-col': 'title', 'data-1p-ignore': true, 'data-lpignore': 'true', maxlength: '300' });
    const kind = h('select', { class: 'tg-input tg-kind', 'aria-label': `Kind of track ${t.position}`, 'data-col': 'kind' });
    for (const k of ['song', 'interlude', 'skit'] as const) kind.appendChild(h('option', { value: k, selected: k === t.kind }, KIND_LABEL[k]));
    const chips = h('span', { class: 'tg-chips' });
    const inherit = h('span', { class: 'tg-inherit', 'aria-hidden': 'true' });
    const entry = h('input', { class: 'tg-entry', 'aria-label': `Add a genre to track ${t.position}`, autocomplete: 'off', spellcheck: 'false', 'data-col': 'genres', 'data-1p-ignore': true, 'data-lpignore': 'true' });
    const genreCell = h('span', { class: 'tg-genre-box' }, chips, inherit, entry);
    const credits = h('a', { class: 'tg-credits', href: `/edit/track/${id}#credits` });
    const editions = t.standard ? null : h('span', { class: 'tg-editions tg-muted' }, `On ${t.editions.join(', ')}`);
    const row = h(
      'div',
      { class: 'tg-row', role: 'row', 'data-id': id },
      h('span', { role: 'cell', class: 'tg-c-check' }, check),
      h('span', { role: 'cell', class: 'tg-c-pos tabular tg-muted' }, String(t.position)),
      h('span', { role: 'cell', class: 'tg-c-title' }, title, editions),
      h('span', { role: 'cell', class: 'tg-c-kind' }, kind),
      h('span', { role: 'cell', class: 'tg-c-genres' }, genreCell),
      h('span', { role: 'cell', class: 'tg-c-credits' }, credits),
    );
    const p: RowParts = { row, check, title, kind, genreCell, chips, inherit, entry, credits };
    parts.set(id, p);
    drawRow(id);

    check.addEventListener('click', (e) => {
      if (e.shiftKey && anchor) {
        const run = rangeOf(model.order, anchor, id);
        for (const r of run) check.checked ? ticked.add(r) : ticked.delete(r);
      } else check.checked ? ticked.add(id) : ticked.delete(id);
      anchor = id;
      drawTicks();
    });

    // Title: kept as typed until Enter, a move, or leaving it.
    const commitTitle = () => {
      const v = title.value.trim();
      if (!v) {
        title.value = model.get(id, 'title') as string;
        return;
      }
      change([{ track: id, field: 'title', value: v }]);
    };
    title.addEventListener('change', commitTitle);
    title.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitTitle();
        move(id, 'title', 1);
      } else if (e.key === 'Escape') {
        title.value = model.get(id, 'title') as string;
      } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !e.altKey) {
        e.preventDefault();
        commitTitle();
        move(id, 'title', e.key === 'ArrowDown' ? 1 : -1);
      } else if (fillKey(e)) {
        e.preventDefault();
        fromAbove(id, 'title');
      }
    });
    title.addEventListener('paste', (e) => {
      const lines = pastedLines(e.clipboardData?.getData('text') ?? '');
      if (lines.length < 2) return;
      e.preventDefault();
      const rows = model.from(id, lines.length);
      const made = change(rows.map((track, i) => ({ track, field: 'title' as const, value: lines[i]! })));
      say(`${made.length} ${made.length === 1 ? 'title' : 'titles'} pasted down.${lines.length > rows.length ? ` ${lines.length - rows.length} more than there are tracks, left out.` : ''}`);
    });

    kind.addEventListener('change', () => change([{ track: id, field: 'kind', value: kind.value }]));
    kind.addEventListener('keydown', (e) => {
      if (fillKey(e)) {
        e.preventDefault();
        fromAbove(id, 'kind');
      }
    });

    // Genres: chips and a box for one more.
    genreCell.addEventListener('click', (e) => {
      if (e.target === genreCell || e.target === inherit || e.target === chips) entry.focus();
    });
    const addTyped = () => {
      const text = entry.value;
      if (!text.trim()) return false;
      entry.value = '';
      addGenres(id, parseGenreList(text, names));
      return true;
    };
    attachSuggest(entry, () => model.get(id, 'genres') as string[], (name) => {
      entry.value = '';
      addGenres(id, [name]);
    });
    entry.addEventListener('keydown', (e) => {
      if (suggest.open && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === 'Escape')) return; // the suggestions have it
      if (e.key === 'Enter') {
        e.preventDefault();
        if (!addTyped()) move(id, 'genres', 1);
      } else if (e.key === ',' || e.key === ';') {
        e.preventDefault();
        addTyped();
      } else if (e.key === 'Backspace' && entry.value === '') {
        const now = model.get(id, 'genres') as string[];
        if (now.length) {
          e.preventDefault();
          change([{ track: id, field: 'genres', value: now.slice(0, -1) }]);
        }
      } else if (e.key === 'Escape') {
        entry.value = '';
      } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && entry.value === '') {
        e.preventDefault();
        move(id, 'genres', e.key === 'ArrowDown' ? 1 : -1);
      } else if (fillKey(e)) {
        e.preventDefault();
        fromAbove(id, 'genres');
      }
    });
    entry.addEventListener('blur', () => window.setTimeout(() => document.activeElement !== entry && !suggest.open && addTyped(), 150));
    entry.addEventListener('paste', (e) => {
      const text = e.clipboardData?.getData('text') ?? '';
      const lines = pastedLines(text);
      if (lines.length >= 2) {
        e.preventDefault();
        askPaste(entry, id, lines);
      } else if (isList(text)) {
        e.preventDefault();
        addGenres(id, parseGenreList(`${entry.value},${text}`, names));
        entry.value = '';
      }
    });
    return row;
  }

  function drawRow(id: string): void {
    const p = parts.get(id)!;
    const t = model.tracks.get(id)!;
    if (document.activeElement !== p.title) p.title.value = t.title;
    p.kind.value = t.kind;
    p.row.classList.toggle('tg-quiet', t.kind !== 'song');
    p.check.setAttribute('aria-label', `Tick ${t.title}`);
    p.chips.replaceChildren(
      ...t.genres.map((g) => {
        const x = h('button', { type: 'button', class: 'tg-chip-x', 'aria-label': `Take ${g} off ${t.title}` }, '×');
        x.addEventListener('click', () => {
          change([{ track: id, field: 'genres', value: (model.get(id, 'genres') as string[]).filter((n) => n !== g) }]);
          p.entry.focus();
        });
        return h('span', { class: 'tg-chip' }, h('span', {}, g), x);
      }),
    );
    p.inherit.textContent = t.genres.length === 0 && albumGenres.length ? `Album’s: ${albumGenres.join(', ')}` : '';
    p.entry.placeholder = t.genres.length ? '' : albumGenres.length ? '' : 'Add a genre';
    const credit = [t.writers.length ? `W ${t.writers.join(', ')}` : '', t.producers.length ? `P ${t.producers.join(', ')}` : ''].filter(Boolean).join(' · ');
    p.credits.textContent = credit || 'No writer yet';
    p.credits.classList.toggle('tg-missing', !t.writers.length);
    p.credits.title = `Edit every credit on ${t.title}`;
    for (const field of ['title', 'kind', 'genres'] as const) {
      const cell = field === 'title' ? p.title : field === 'kind' ? p.kind : p.genreCell;
      cell.classList.toggle('tg-dirty', dirty.has(`${id} ${field}`));
    }
  }

  // ── Changes, saving, undo ───────────────────────────────────────────
  function change(changes: Change[]): Change[] {
    const made = model.apply(changes);
    for (const c of made) {
      dirty.add(`${c.track} ${c.field}`);
      drawRow(c.track);
    }
    if (made.length) {
      failure = null;
      schedule();
    }
    refreshStatus();
    if (ticked.size) drawBar();
    return made;
  }

  function undo(): void {
    const made = model.undo();
    if (!made.length) return;
    for (const c of made) {
      dirty.add(`${c.track} ${c.field}`);
      drawRow(c.track);
    }
    say(made.length === 1 ? 'Undone.' : `Undone, on ${new Set(made.map((c) => c.track)).size} tracks.`);
    schedule();
  }

  function schedule(): void {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void flush(), SAVE_AFTER_MS);
    refreshStatus();
  }

  async function send(body: unknown, keepalive = false): Promise<{ tracks: SheetTrack[]; albumGenres: string[]; credited?: number }> {
    const response = await fetch('/api/write/album/tracks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      keepalive,
    });
    const json = (await response.json().catch(() => ({}))) as { error?: string; tracks?: SheetTrack[]; albumGenres?: string[]; credited?: number };
    if (!response.ok || !json.tracks) throw new Error(json.error ?? (response.status === 401 || response.status === 403 ? 'You are signed out: sign in and try again.' : 'That could not be saved.'));
    return { tracks: json.tracks, albumGenres: json.albumGenres ?? albumGenres, credited: json.credited };
  }

  async function flush(keepalive = false): Promise<void> {
    window.clearTimeout(timer);
    if (inFlight) return;
    const batch = model.takePending();
    if (!batch.length) return refreshStatus();
    inFlight = true;
    failure = null;
    refreshStatus();
    try {
      const saved = await send({ album: init.album, changes: batch }, keepalive);
      settle(saved);
      for (const c of batch) {
        const key = `${c.track} ${c.field}`;
        if (!model.isWaiting(key)) dirty.delete(key);
      }
      for (const c of batch) drawRow(c.track);
      flash(batch);
    } catch (error) {
      model.restore(batch);
      failure = error instanceof Error ? error.message : 'That could not be saved.';
    } finally {
      inFlight = false;
      refreshStatus();
      if (model.waiting && !failure) schedule();
    }
  }

  function settle(saved: { tracks: SheetTrack[]; albumGenres: string[] }): void {
    model.settle(saved.tracks);
    const genresMoved = saved.albumGenres.join() !== albumGenres.join();
    albumGenres = saved.albumGenres;
    if (genresMoved) for (const id of model.order) drawRow(id);
  }

  function flash(batch: Change[]): void {
    for (const c of batch) {
      const p = parts.get(c.track);
      if (!p) continue;
      const cell = c.field === 'title' ? p.title : c.field === 'kind' ? p.kind : p.genreCell;
      cell.classList.remove('tg-saved');
      void cell.offsetWidth;
      cell.classList.add('tg-saved');
    }
  }

  async function credit(mode: 'add' | 'remove'): Promise<void> {
    const name = who.value.trim();
    if (!name) return who.focus();
    if (!ticked.size) return;
    await flush();
    const roleLabel = role.selectedOptions[0]?.textContent?.toLowerCase() ?? 'credit';
    inFlight = true;
    note = mode === 'add' ? `Crediting ${name}…` : `Taking ${name} off…`;
    refreshStatus();
    try {
      const saved = await send({ album: init.album, credit: { role: role.value, who: name, mode, tracks: [...ticked] } });
      settle(saved);
      for (const t of saved.tracks) drawRow(t.id);
      const n = saved.credited ?? 0;
      say(n === 0 ? `Nothing to change: ${mode === 'add' ? 'already credited' : 'not credited'} on those.` : `${name} ${mode === 'add' ? 'added' : 'taken off'} as ${roleLabel} on ${n} ${n === 1 ? 'track' : 'tracks'}.`);
      if (mode === 'add') who.value = '';
    } catch (error) {
      say(error instanceof Error ? error.message : 'That could not be saved.', true);
    } finally {
      inFlight = false;
      refreshStatus();
      if (model.waiting) schedule();
    }
  }

  function say(text: string, isError = false): void {
    note = text;
    if (isError) failure = text;
    window.clearTimeout(noteTimer);
    noteTimer = window.setTimeout(() => {
      note = null;
      refreshStatus();
    }, 4500);
    refreshStatus();
  }

  function refreshStatus(): void {
    const waiting = model.waiting;
    retry.hidden = !failure;
    status.classList.toggle('tg-error', Boolean(failure));
    status.textContent = failure
      ? `Not saved: ${failure}`
      : inFlight
        ? 'Saving…'
        : waiting
          ? 'Saving…'
          : note ?? (dirty.size ? 'Saving…' : 'All changes saved');
    undoButton.disabled = !model.canUndo;
  }

  // ── Moving, filling, pasting ────────────────────────────────────────
  function move(id: string, col: Field, step: number): void {
    const i = model.order.indexOf(id) + step;
    const next = model.order[i];
    if (!next) return;
    const p = parts.get(next)!;
    const target = col === 'title' ? p.title : col === 'kind' ? p.kind : p.entry;
    target.focus();
    if (target instanceof HTMLInputElement) target.select();
  }

  function fillKey(e: KeyboardEvent): boolean {
    return (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'd';
  }

  function fromAbove(id: string, field: Field): void {
    const above = model.order[model.order.indexOf(id) - 1];
    if (!above) return;
    const made = change([{ track: id, field, value: model.get(above, field) }]);
    if (made.length) say(`Copied from the track above.`);
  }

  function addGenres(id: string, wanted: string[]): void {
    if (!wanted.length) return;
    const now = model.get(id, 'genres') as string[];
    const next = merge(now, wanted);
    if (next.length >= MAX_GENRES && now.length + wanted.length > MAX_GENRES) say(`Only ${MAX_GENRES} genres a track.`);
    change([{ track: id, field: 'genres', value: next }]);
  }

  /** Several lines pasted into a genre cell: down the column, or all into this one? */
  function askPaste(entry: HTMLInputElement, id: string, lines: string[]): void {
    const rows = model.from(id, lines.length);
    const down = h('button', { type: 'button', class: 'button small button--primary' }, `One a track, down ${rows.length}`);
    const here = h('button', { type: 'button', class: 'button small' }, 'All into this track');
    const menu = h('div', { class: 'tg-ask', role: 'dialog', 'aria-label': `Paste ${lines.length} lines` }, h('p', {}, `Paste ${lines.length} lines:`), down, here);
    const close = () => {
      menu.remove();
      document.removeEventListener('keydown', onKey, true);
      entry.focus();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    };
    down.addEventListener('click', () => {
      const made = change(rows.map((track, i) => ({ track, field: 'genres' as const, value: merge(model.get(track, 'genres') as string[], parseGenreList(lines[i]!, names)) })));
      close();
      say(`Genres pasted down ${made.length} ${made.length === 1 ? 'track' : 'tracks'}.`);
    });
    here.addEventListener('click', () => {
      close();
      addGenres(id, parseGenreList(lines.join('\n'), names));
    });
    document.addEventListener('keydown', onKey, true);
    entry.closest('.tg-c-genres')!.appendChild(menu);
    down.focus();
  }

  // ── Ticks ───────────────────────────────────────────────────────────
  function setTicked(ids: string[]): void {
    ticked.clear();
    for (const id of ids) ticked.add(id);
    anchor = null;
    drawTicks();
  }

  function drawTicks(): void {
    for (const [id, p] of parts) {
      p.check.checked = ticked.has(id);
      p.row.classList.toggle('tg-ticked', ticked.has(id));
    }
    all.checked = ticked.size > 0 && ticked.size === model.order.length;
    all.indeterminate = ticked.size > 0 && ticked.size < model.order.length;
    bar.hidden = ticked.size === 0;
    if (ticked.size) drawBar();
  }

  function drawBar(): void {
    count.textContent = `${ticked.size} ${ticked.size === 1 ? 'track' : 'tracks'} ticked`;
    const present = [...new Set([...ticked].flatMap((id) => model.get(id, 'genres') as string[]))].sort();
    removeGenre.replaceChildren(h('option', { value: '' }, present.length ? 'Take one off…' : 'None to take off'), ...present.map((g) => h('option', { value: g }, g)));
    removeGenre.disabled = present.length === 0;
  }

  // ── Suggestions: one list, under whichever box is being typed in ────
  function attachSuggest(input: HTMLInputElement, taken: () => string[], choose: (name: string) => void): void {
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-controls', suggest.el.id);
    input.addEventListener('input', () => suggest.show(input, taken(), choose));
    input.addEventListener('blur', () => window.setTimeout(() => suggest.owner === input && suggest.hide(), 120));
    input.addEventListener('keydown', (e) => {
      if (!suggest.open || suggest.owner !== input) return;
      // Handled here, the cell's own keys must not act on it too (Enter would also move down).
      if (['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(e.key)) e.stopImmediatePropagation();
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        suggest.step(e.key === 'ArrowDown' ? 1 : -1);
      } else if (e.key === 'Enter') {
        const name = suggest.current();
        suggest.hide();
        if (name) {
          e.preventDefault();
          choose(name);
        } else if (input.value.trim()) {
          // No suggestion highlighted: the typed text, as typed.
          e.preventDefault();
          const typed = input.value;
          input.value = '';
          for (const n of parseGenreList(typed, names)) choose(n);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        suggest.hide();
      }
    });
  }

  // Ctrl+Z: the sheet's undo, unless a box has typing of its own to undo.
  // On the document: after a click on the sheet's plain parts, focus sits on the page, not in it.
  document.addEventListener('keydown', (e) => {
    if (!((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z')) return;
    const el = document.activeElement;
    // In another form's box on the page, Ctrl+Z is that box's own.
    const typing = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || (el instanceof HTMLElement && el.isContentEditable);
    if (typing && !root.contains(el)) return;
    if (el instanceof HTMLInputElement && el.classList.contains('tg-title')) {
      const id = el.closest<HTMLElement>('[data-id]')?.dataset.id;
      if (id && el.value !== model.get(id, 'title')) return;
    }
    if (el instanceof HTMLInputElement && (el.classList.contains('tg-entry') || el.classList.contains('tg-bar-input')) && el.value) return;
    e.preventDefault();
    undo();
  });

  // Nothing left unsaved on the way out.
  window.addEventListener('beforeunload', (e) => {
    if (model.waiting || inFlight) {
      void flush(true);
      e.preventDefault();
    }
  });
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && void flush(true));
}

/** Genres a track already has, then the new ones not among them, at most the limit. */
function merge(now: string[], add: string[]): string[] {
  const have = new Set(now.map(genreKey));
  return [...now, ...add.filter((g) => !have.has(genreKey(g)))].slice(0, MAX_GENRES);
}

/** The one suggestion list, shared by every genre box on the page. */
const suggest = (() => {
  const el = document.createElement('ul');
  el.id = 'tg-suggest';
  el.className = 'tg-suggest';
  el.setAttribute('role', 'listbox');
  el.hidden = true;
  let names: string[] = [];
  let active = -1;
  let chooseFn: ((name: string) => void) | null = null;
  const api = {
    el,
    owner: null as HTMLInputElement | null,
    open: false,
    setNames(all: string[]) {
      names = all;
    },
    show(input: HTMLInputElement, taken: string[], choose: (name: string) => void) {
      const q = input.value.trim().toLowerCase();
      const takenKeys = new Set(taken.map(genreKey));
      const free = q ? names.filter((n) => !takenKeys.has(genreKey(n))) : [];
      const starts = free.filter((n) => n.toLowerCase().startsWith(q));
      const has = free.filter((n) => !n.toLowerCase().startsWith(q) && n.toLowerCase().includes(q));
      const matches = [...starts, ...has].slice(0, 8);
      if (!matches.length) return api.hide();
      if (!el.isConnected) document.body.appendChild(el);
      chooseFn = choose;
      api.owner?.setAttribute('aria-expanded', 'false');
      api.owner = input;
      el.replaceChildren(
        ...matches.map((m, i) => {
          const li = document.createElement('li');
          li.id = `tg-suggest-${i}`;
          li.setAttribute('role', 'option');
          li.setAttribute('aria-selected', 'false');
          li.textContent = m;
          li.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            api.hide();
            chooseFn?.(m);
            input.focus();
          });
          return li;
        }),
      );
      // Under the box, as wide as it (at least 200px), and never past the screen's edge.
      const box = input.getBoundingClientRect();
      const width = Math.min(Math.max(box.width, 200), window.innerWidth - 16);
      el.style.width = `${width}px`;
      el.style.left = `${Math.max(8, Math.min(box.left, window.innerWidth - width - 8))}px`;
      el.style.top = `${box.bottom + 4}px`;
      el.hidden = false;
      api.open = true;
      active = -1;
      input.setAttribute('aria-expanded', 'true');
      input.removeAttribute('aria-activedescendant');
    },
    step(by: number) {
      const items = [...el.querySelectorAll<HTMLLIElement>('li')];
      if (!items.length) return;
      active = (active + by + items.length) % items.length;
      items.forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
      items[active]!.scrollIntoView({ block: 'nearest' });
      api.owner?.setAttribute('aria-activedescendant', items[active]!.id);
    },
    current(): string | null {
      return active >= 0 ? (el.querySelectorAll('li')[active]?.textContent ?? null) : null;
    },
    hide() {
      el.hidden = true;
      api.open = false;
      active = -1;
      api.owner?.setAttribute('aria-expanded', 'false');
      api.owner?.removeAttribute('aria-activedescendant');
    },
  };
  window.addEventListener('scroll', () => api.open && api.hide(), { passive: true });
  return api;
})();

/** Every grid on the page, from its data. */
export function mountAll(): void {
  for (const root of document.querySelectorAll<HTMLElement>('[data-track-grid]')) {
    const data = root.parentElement?.querySelector<HTMLScriptElement>('script[data-track-sheet]');
    if (!data || root.dataset.ready) continue;
    root.dataset.ready = '1';
    const init = JSON.parse(data.textContent ?? '{}') as GridInit;
    suggest.setNames(init.genreNames);
    mountTrackGrid(root, init);
  }
}
