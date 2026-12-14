/**
 * Laying out a grid of tiles of different sizes (the front page's top):
 * each tile asks for a width and height in cells, they are packed the way
 * CSS's dense grid packs them (each in the first place it fits), and the
 * cells left empty at the end of the last row are taken up, so the grid
 * never ends on a hole. Pure, and tested.
 */

export interface TileAsk {
  w: number;
  h: number;
}

/** Where each tile lands, packed as CSS's dense grid packs them. */
function pack(tiles: TileAsk[], cols: number) {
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
  return { widths, grid, place };
}

/** Each tile's width once the last row is closed up. */
export function closeUp(tiles: TileAsk[], cols: number): number[] {
  const { widths, grid, place } = pack(tiles, cols);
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
 * Rather than one tile stretched across the end of a short last row, the
 * tiles on that row share it: the empty cells go one each, from the first,
 * so two tiles in five columns are three and two wide. Where a taller tile
 * reaches into the last row, as closeUp.
 */
export function evenRows(tiles: TileAsk[], cols: number): number[] {
  let { widths, grid, place } = pack(tiles, cols);
  const last = grid.length - 1;
  if (last < 0) return widths;
  let owners = [...new Set(grid[last]!.filter((v): v is number => v !== null))];
  // One tile alone on the last row: the one before it comes down to share
  // it, the tile before that widening to fill the row it left.
  const alone = owners[0]!;
  if (owners.length === 1 && cols > 2 && alone >= 2) {
    const [before, wider] = [alone - 1, alone - 2];
    if (place[before]!.row === last - 1 && place[wider]!.row === last - 1 && tiles[before]!.h === 1 && tiles[wider]!.h === 1) {
      const asks = tiles.map((t, i) => (i === wider ? { ...t, w: widths[i]! + 1 } : t));
      const again = pack(asks, cols);
      if (again.grid.length - 1 === last && again.place[before]!.row === last) {
        ({ widths, grid, place } = again);
        tiles = asks;
        owners = [...new Set(grid[last]!.filter((v): v is number => v !== null))];
      }
    }
  }
  if (owners.length === 0 || owners.some((i) => place[i]!.row !== last || tiles[i]!.h !== 1)) return closeUp(tiles, cols);
  let spare = cols - owners.reduce((n, i) => n + widths[i]!, 0);
  for (let k = 0; spare > 0; k = (k + 1) % owners.length, spare--) widths[owners[k]!]! += 1;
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
