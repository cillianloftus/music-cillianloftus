/**
 * The track sheet's state without the page (TrackGrid.astro draws it):
 * each track's values, the changes waiting to be saved, and an undo
 * history of changes in the groups they were made in (one cell, one paste
 * down the column, one action across ticked rows). Pure, so it is tested
 * on its own.
 */

import type { SheetTrack } from '../album-tracks';

export type Field = 'title' | 'kind' | 'genres';
export type Value = string | string[];

export interface Change {
  track: string;
  field: Field;
  value: Value;
}

interface Step {
  track: string;
  field: Field;
  before: Value;
  after: Value;
}

const same = (a: Value, b: Value) => (Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x, i) => x === b[i]) : a === b);

export class SheetModel {
  readonly tracks: Map<string, SheetTrack>;
  readonly order: string[];
  /** Waiting to be sent: one per track and field, the latest value. */
  private pending = new Map<string, Change>();
  private history: Step[][] = [];

  constructor(tracks: SheetTrack[]) {
    this.tracks = new Map(tracks.map((t) => [t.id, { ...t }]));
    this.order = tracks.map((t) => t.id);
  }

  get(track: string, field: Field): Value {
    const t = this.tracks.get(track)!;
    return field === 'genres' ? [...t.genres] : t[field];
  }

  /**
   * Makes changes as one undoable group; those that change nothing are
   * dropped. Answers the changes that took.
   */
  apply(changes: Change[], { undoable = true } = {}): Change[] {
    const steps: Step[] = [];
    for (const c of changes) {
      const t = this.tracks.get(c.track);
      if (!t) continue;
      const before = this.get(c.track, c.field);
      if (same(before, c.value)) continue;
      if (c.field === 'genres') t.genres = [...(c.value as string[])];
      else if (c.field === 'title') t.title = c.value as string;
      else t.kind = c.value as SheetTrack['kind'];
      this.pending.set(`${c.track} ${c.field}`, { track: c.track, field: c.field, value: Array.isArray(c.value) ? [...c.value] : c.value });
      steps.push({ track: c.track, field: c.field, before, after: c.value });
    }
    if (steps.length && undoable) this.history.push(steps);
    return steps.map((s) => ({ track: s.track, field: s.field, value: s.after }));
  }

  get canUndo(): boolean {
    return this.history.length > 0;
  }

  /** Takes back the last group: its values as they were, saved like any change. */
  undo(): Change[] {
    const steps = this.history.pop();
    if (!steps) return [];
    return this.apply(
      [...steps].reverse().map((s) => ({ track: s.track, field: s.field, value: s.before })),
      { undoable: false },
    );
  }

  /** Everything waiting, handed over to be sent (and no longer waiting). */
  takePending(): Change[] {
    const out = [...this.pending.values()];
    this.pending.clear();
    return out;
  }

  /** A send that failed: its changes wait again, unless something newer replaced them. */
  restore(changes: Change[]): void {
    for (const c of changes) {
      const key = `${c.track} ${c.field}`;
      if (!this.pending.has(key)) this.pending.set(key, c);
    }
  }

  get waiting(): number {
    return this.pending.size;
  }

  /** Whether a cell ("track field") has a change waiting to be sent. */
  isWaiting(key: string): boolean {
    return this.pending.has(key);
  }

  /**
   * The server's word on tracks after a save, except for fields still
   * waiting to be sent (the newer local value stands).
   */
  settle(tracks: SheetTrack[]): void {
    for (const t of tracks) {
      const mine = this.tracks.get(t.id);
      if (!mine) continue;
      for (const field of ['title', 'kind', 'genres'] as const) {
        if (this.pending.has(`${t.id} ${field}`)) continue;
        if (field === 'genres') mine.genres = [...t.genres];
        else if (field === 'title') mine.title = t.title;
        else mine.kind = t.kind;
      }
      mine.writers = t.writers;
      mine.producers = t.producers;
    }
  }

  /** The tracks from `from` on, in order, for a paste down the column. */
  from(track: string, count: number): string[] {
    const i = this.order.indexOf(track);
    return i < 0 ? [] : this.order.slice(i, i + count);
  }
}

/** Pasted text as lines, blank ones and surrounding space dropped. */
export function pastedLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/\t+$/, '').trim())
    .filter(Boolean);
}

/** Ticks from `anchor` to `to` inclusive, in order, for a shift-click. */
export function rangeOf(order: string[], anchor: string, to: string): string[] {
  const a = order.indexOf(anchor);
  const b = order.indexOf(to);
  if (a < 0 || b < 0) return [to];
  return order.slice(Math.min(a, b), Math.max(a, b) + 1);
}
