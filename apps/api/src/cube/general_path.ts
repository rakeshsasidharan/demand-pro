import type { AnyAggregator } from '@demandpro/aggregation';

/** One run of the evaluation: collapse `dims` together with one aggregator. */
export interface ReductionRun {
  /** Dimension numbers: 0..n-1 are the cube dimensions, n is time. Collapsed together. */
  readonly dims: readonly number[];
  readonly aggregator: AnyAggregator;
}

/** Cells to reduce: one per (intersection, week), with its coordinates. */
export interface CellSet {
  readonly count: number;
  /** `dimensionCount` coordinates per cell, row-major: leaf positions, then the week. */
  readonly coordinates: Int32Array;
  readonly values: Float64Array;
  /** NaN where a cell has no weight; all NaN when the measure has no weight measure. */
  readonly weights: Float64Array;
}

/**
 * Group-reduces cells along the runs, one run at a time (tech spec §6.1 rule 3, §6.3 step 4).
 * Each run groups by the dimensions that remain, visits a group's cells in the order of the
 * collapsed dimensions' coordinates (so `first` and `last` are positional), and applies the
 * run's aggregator. Consecutive dimensions that share one unordered rule form a single run, so
 * a rule that is the same everywhere gives the same answer as the single-pass fast path.
 *
 * Between runs a group's value is finalized; its weight is the total weight of the inputs that
 * had both a value and a weight, which is what a later `weightedAverage` step needs.
 */
export function reduceCells(
  cells: CellSet,
  dimensionCount: number,
  runs: readonly ReductionRun[],
): number | null {
  let coordinates = cells.coordinates;
  let values = cells.values;
  let weights = cells.weights;
  let count = cells.count;
  let remaining = Array.from({ length: dimensionCount }, (_, index) => index);

  for (const run of runs) {
    const collapsed = new Set(run.dims);
    const keep = remaining.filter((dimension) => !collapsed.has(dimension));
    const order = Array.from({ length: count }, (_, index) => index);
    order.sort((x, y) => {
      for (const dimension of keep) {
        const difference =
          (coordinates[x * dimensionCount + dimension] as number) -
          (coordinates[y * dimensionCount + dimension] as number);
        if (difference !== 0) {
          return difference;
        }
      }
      for (const dimension of run.dims) {
        const difference =
          (coordinates[x * dimensionCount + dimension] as number) -
          (coordinates[y * dimensionCount + dimension] as number);
        if (difference !== 0) {
          return difference;
        }
      }
      return x - y;
    });

    const nextCoordinates: number[] = [];
    const nextValues: number[] = [];
    const nextWeights: number[] = [];
    let start = 0;
    while (start < order.length) {
      const first = order[start] as number;
      let end = start + 1;
      while (end < order.length) {
        const candidate = order[end] as number;
        if (
          keep.some(
            (dimension) =>
              coordinates[candidate * dimensionCount + dimension] !==
              coordinates[first * dimensionCount + dimension],
          )
        ) {
          break;
        }
        end += 1;
      }
      let state = run.aggregator.init();
      let weightTotal = 0;
      let weighted = false;
      for (let at = start; at < end; at += 1) {
        const cell = order[at] as number;
        const value = values[cell] as number;
        const weight = weights[cell] as number;
        const hasValue = value === value;
        const hasWeight = weight === weight;
        state = run.aggregator.add(state, hasValue ? value : null, hasWeight ? weight : null);
        if (hasValue && hasWeight) {
          weightTotal += weight;
          weighted = true;
        }
      }
      for (let dimension = 0; dimension < dimensionCount; dimension += 1) {
        nextCoordinates.push(
          keep.includes(dimension)
            ? (coordinates[first * dimensionCount + dimension] as number)
            : 0,
        );
      }
      nextValues.push(run.aggregator.finalize(state) ?? Number.NaN);
      nextWeights.push(weighted ? weightTotal : Number.NaN);
      start = end;
    }
    coordinates = Int32Array.from(nextCoordinates);
    values = Float64Array.from(nextValues);
    weights = Float64Array.from(nextWeights);
    count = nextValues.length;
    remaining = keep;
  }
  if (count === 0) {
    return null;
  }
  const result = values[0] as number;
  return result === result ? result : null;
}
