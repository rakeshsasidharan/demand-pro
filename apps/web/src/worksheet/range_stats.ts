/** What the status bar shows of a selection (tech spec §10.4): how many cells, and their sum. */
export interface RangeStats {
  /** Cells in the selection, loaded or not. */
  readonly cells: number;
  /** Cells that hold a number. */
  readonly numeric: number;
  readonly sum: number;
  /** Some cells are still loading, so the sum is not final. */
  readonly loading: boolean;
}

export function summariseRange(values: Iterable<number | null | undefined>): RangeStats {
  let cells = 0;
  let numeric = 0;
  let sum = 0;
  let loading = false;
  for (const value of values) {
    cells += 1;
    if (value === undefined) {
      loading = true;
    } else if (value !== null) {
      numeric += 1;
      sum += value;
    }
  }
  return { cells, numeric, sum, loading };
}
