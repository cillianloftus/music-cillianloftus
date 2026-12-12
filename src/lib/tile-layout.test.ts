import { describe, expect, it } from 'vitest';
import { closeUp, closeUpColumns } from './tile-layout';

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
