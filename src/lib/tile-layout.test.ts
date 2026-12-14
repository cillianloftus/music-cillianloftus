import { describe, expect, it } from 'vitest';
import { closeUp, closeUpColumns, evenRows } from './tile-layout';

describe('closeUp', () => {
  it('leaves a full grid alone', () => {
    expect(closeUp([{ w: 1, h: 2 }, { w: 1, h: 1 }, { w: 1, h: 1 }, { w: 1, h: 1 }, { w: 1, h: 1 }], 2)).toEqual([1, 1, 1, 1, 1]);
  });

  it('stretches the last tile over a hole at the end', () => {
    // A tall one and three singles in two columns: the third single is alone on its row.
    expect(closeUp([{ w: 1, h: 2 }, { w: 1, h: 1 }, { w: 1, h: 1 }, { w: 1, h: 1 }], 2)).toEqual([1, 1, 1, 2]);
  });

  it('packs densely, as CSS does: a single fills the gap a wide one left', () => {
    // Two columns: single, wide (next row), single (back into row one's gap).
    expect(closeUp([{ w: 1, h: 1 }, { w: 2, h: 1 }, { w: 1, h: 1 }], 2)).toEqual([1, 2, 1]);
  });

  it('closes up four columns too', () => {
    // A 2x2, then five singles: two rows of two beside it, then one alone.
    expect(closeUp([{ w: 2, h: 2 }, ...Array(5).fill({ w: 1, h: 1 })], 4)).toEqual([2, 1, 1, 1, 1, 4]);
  });

  it('never asks for more than the columns', () => {
    expect(closeUp([{ w: 4, h: 1 }], 2)).toEqual([2]);
  });
});

describe('closeUpColumns', () => {
  it('fills column by column and stretches the last tile down over a hole', () => {
    // Four rows: a 2x2 takes the top of two columns, singles fill below it
    // (two each), then a fifth single starts column three alone and is
    // stretched to the full height.
    expect(closeUpColumns([{ w: 2, h: 2 }, ...Array(5).fill({ w: 1, h: 1 })], 4)).toEqual([2, 1, 1, 1, 1, 4]);
  });

  it('leaves a wide tile at the end alone', () => {
    // Two rows: a single, then a two-column tile under it; the cell beside the single stays empty, out of the wide tile's reach.
    expect(closeUpColumns([{ w: 1, h: 1 }, { w: 2, h: 1 }], 2)).toEqual([1, 1]);
  });
});

describe('evenRows', () => {
  it('shares a short last row among the tiles on it', () => {
    // Home on a computer: the album 2x2 and thirteen singles in five
    // columns: three full rows, then two singles that take three and two.
    const widths = evenRows([{ w: 2, h: 2 }, ...Array(13).fill({ w: 1, h: 1 })], 5);
    expect(widths.slice(-2)).toEqual([3, 2]);
    expect(widths.slice(0, -2).every((w, i) => w === (i === 0 ? 2 : 1))).toBe(true);
  });

  it('never leaves one tile alone on the last row', () => {
    // The album and twelve singles in five columns: the eleventh widens,
    // the twelfth comes down beside the last, and they share the row.
    const widths = evenRows([{ w: 2, h: 2 }, ...Array(12).fill({ w: 1, h: 1 })], 5);
    expect(widths).toEqual([2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 3, 2]);
  });

  it('leaves rows that come out even alone', () => {
    expect(evenRows(Array(8).fill({ w: 1, h: 1 }), 4)).toEqual(Array(8).fill(1));
  });

  it('closes up as closeUp does where a tall tile reaches the last row', () => {
    const tiles = [{ w: 1, h: 1 }, { w: 1, h: 2 }, { w: 1, h: 1 }];
    expect(evenRows(tiles, 2)).toEqual(closeUp(tiles, 2));
  });
});
