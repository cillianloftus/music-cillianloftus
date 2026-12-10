import { describe, expect, it } from 'vitest';
import type { SheetTrack } from '../album-tracks';
import { SheetModel, pastedLines, rangeOf } from './sheet-model';

const track = (id: string, extra: Partial<SheetTrack> = {}): SheetTrack => ({
  id,
  title: `Song ${id}`,
  disc: 1,
  position: Number(id.slice(1)),
  standard: true,
  editions: ['Album'],
  kind: 'song',
  genres: [],
  writers: [],
  producers: [],
  lengthMs: 200_000,
  ...extra,
});

const model = () => new SheetModel([track('t1'), track('t2', { genres: ['jazz rap'] }), track('t3')]);

describe('SheetModel', () => {
  it('keeps one waiting change per cell, the latest', () => {
    const m = model();
    m.apply([{ track: 't1', field: 'title', value: 'One' }]);
    m.apply([{ track: 't1', field: 'title', value: 'One!' }]);
    m.apply([{ track: 't2', field: 'genres', value: ['jazz rap', 'boom bap'] }]);
    expect(m.takePending()).toEqual([
      { track: 't1', field: 'title', value: 'One!' },
      { track: 't2', field: 'genres', value: ['jazz rap', 'boom bap'] },
    ]);
    expect(m.waiting).toBe(0);
  });

  it('drops a change that changes nothing, and does not make it undoable', () => {
    const m = model();
    expect(m.apply([{ track: 't2', field: 'genres', value: ['jazz rap'] }])).toEqual([]);
    expect(m.canUndo).toBe(false);
  });

  it('undoes a whole group at once, and the undo is saved like a change', () => {
    const m = model();
    m.apply([
      { track: 't1', field: 'kind', value: 'skit' },
      { track: 't3', field: 'kind', value: 'skit' },
    ]);
    m.takePending();
    expect(m.undo()).toEqual([
      { track: 't3', field: 'kind', value: 'song' },
      { track: 't1', field: 'kind', value: 'song' },
    ]);
    expect(m.get('t1', 'kind')).toBe('song');
    expect(m.waiting).toBe(2);
    expect(m.canUndo).toBe(false);
  });

  it('puts a failed send back without overwriting a newer edit', () => {
    const m = model();
    m.apply([{ track: 't1', field: 'title', value: 'A' }]);
    const sent = m.takePending();
    m.apply([{ track: 't1', field: 'title', value: 'B' }]);
    m.restore(sent);
    expect(m.takePending()).toEqual([{ track: 't1', field: 'title', value: 'B' }]);
  });

  it('takes the server’s word, except where a newer edit is waiting', () => {
    const m = model();
    m.apply([{ track: 't1', field: 'title', value: 'Typed since' }]);
    m.settle([track('t1', { title: 'Saved earlier', genres: ['funk'], writers: ['Someone'] })]);
    expect(m.get('t1', 'title')).toBe('Typed since');
    expect(m.get('t1', 'genres')).toEqual(['funk']);
    expect(m.tracks.get('t1')!.writers).toEqual(['Someone']);
  });

  it('finds the rows a paste fills', () => {
    expect(model().from('t2', 5)).toEqual(['t2', 't3']);
  });
});

describe('helpers', () => {
  it('reads pasted lines and shift-click ranges', () => {
    expect(pastedLines('One\r\n\n  Two \t\nThree\n')).toEqual(['One', 'Two', 'Three']);
    expect(rangeOf(['a', 'b', 'c', 'd'], 'c', 'a')).toEqual(['a', 'b', 'c']);
    expect(rangeOf(['a', 'b'], 'x', 'b')).toEqual(['b']);
  });
});
