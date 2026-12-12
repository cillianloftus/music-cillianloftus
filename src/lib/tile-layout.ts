/**
 * Laying out a grid of tiles of different sizes (the front page's top):
 * each tile asks for a width and height in cells, they are packed the way
 * CSS's dense grid packs them (each in the first place it fits), and the
 * last tile in the last row is stretched across any cells left empty at
 * its end, so the grid never ends on a hole. Pure, and tested.
 */

export interface TileAsk {
  w: number;
  h: number;
}

/** Each tile's width once the last row is closed up. */
export function closeUp(tiles: TileAsk[], cols: number): number[] {
  const widths = tiles.map((t) => Math.min(t.w, cols));
  const grid: (number | null)[][] = [];
  const cell = (r: number, c: number) => (grid[r] ??= Array(cols).fill(null))[c];
  const place: { row: number; col: number }[] = [];
  tiles.forEach((t, i) => {
    const w = widths[i]!;
    for (let r = 0; ; r++) {
      for (let c = 0; c + w <= cols; c++) {
        let fits = true;
        for (let y = r; y < r + t.h && fits; y++) for (let x = c; x < c + w && fits; x++) if (cell(y, x) !== null) fits = false;
        if (!fits) continue;
        for (let y = r; y < r + t.h; y++) for (let x = c; x < c + w; x++) grid[y]![x] = i;
        place[i] = { row: r, col: c };
        return;
      }
    }
  });
  const last = grid.length - 1;
  if (last < 0) return widths;
  const row = grid[last]!;
  const filled = row.findLastIndex((v) => v !== null);
  const owner = row[filled];
  // Stretch the tile at the end of the last row over the empty cells after it, if they are all empty.
  if (owner !== null && owner !== undefined && filled < cols - 1 && row.slice(filled + 1).every((v) => v === null) && place[owner]!.row === last && tiles[owner]!.h === 1) {
    widths[owner] = widths[owner]! + (cols - 1 - filled);
  }
  return widths;
}

/**
 * The same for a grid that fills column by column and scrolls sideways
 * (`grid-auto-flow: column dense` over a fixed number of rows): each tile's
 * height once the last column is closed up. It is the grid above turned on
 * its side.
 */
export function closeUpColumns(tiles: TileAsk[], rows: number): number[] {
  return closeUp(
    tiles.map((t) => ({ w: t.h, h: t.w })),
    rows,
  );
}
