/**
 * The columns a cell of `cells` columns starting at column `x` shows in a grid `cols` wide: all of them inside the grid,
 * the half that fits for a wide cell on the last column (the DOM rows clip it there), none past the edge.
 */
export function shownCells(x: number, cells: number, cols: number): number {
  return Math.max(0, Math.min(cells, cols - x));
}
