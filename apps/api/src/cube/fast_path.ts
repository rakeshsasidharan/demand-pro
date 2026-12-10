import type { AggregationRule } from '@demandpro/domain';

/** The built-in rules the typed fast path implements (tech spec §6.3 step 2). */
export type FastRule = 'sum' | 'average' | 'min' | 'max' | 'weightedAverage';

export function isFastRule(rule: AggregationRule): rule is FastRule {
  return (
    rule === 'sum' ||
    rule === 'average' ||
    rule === 'min' ||
    rule === 'max' ||
    rule === 'weightedAverage'
  );
}

/**
 * Partial aggregation state for every week of a scope, kept as typed arrays so a period cell
 * can merge a range of weeks. `a` is the total (sum, average), the minimum, the maximum or the
 * weighted total; `b` is the weight total (weightedAverage only); `n` counts inputs seen. A week
 * with `n = 0` has no data.
 */
export interface WeeklyPartials {
  readonly rule: FastRule;
  readonly a: Float64Array;
  readonly b: Float64Array | undefined;
  readonly n: Int32Array;
}

/**
 * Folds the intersections of a scope into per-week partials. `rows` are intersection indexes;
 * `values` and `weights` are `rowCount × weekCount` arrays with NaN for null.
 */
export function reduceWeekly(
  rule: FastRule,
  rows: Int32Array,
  weekCount: number,
  values: Float64Array,
  weights: Float64Array | undefined,
): WeeklyPartials {
  const a = new Float64Array(weekCount);
  const n = new Int32Array(weekCount);
  if (rule === 'min') {
    a.fill(Infinity);
  } else if (rule === 'max') {
    a.fill(-Infinity);
  }
  let b: Float64Array | undefined;
  if (rule === 'weightedAverage') {
    b = new Float64Array(weekCount);
  }
  if (rule === 'sum' || rule === 'average') {
    sumRows(rows, weekCount, values, a, n);
    return { rule, a, b, n };
  }
  for (let r = 0; r < rows.length; r += 1) {
    const base = (rows[r] as number) * weekCount;
    switch (rule) {
      case 'min':
        for (let w = 0; w < weekCount; w += 1) {
          const value = values[base + w] as number;
          if (value === value) {
            if (value < (a[w] as number)) {
              a[w] = value;
            }
            n[w] = (n[w] as number) + 1;
          }
        }
        break;
      case 'max':
        for (let w = 0; w < weekCount; w += 1) {
          const value = values[base + w] as number;
          if (value === value) {
            if (value > (a[w] as number)) {
              a[w] = value;
            }
            n[w] = (n[w] as number) + 1;
          }
        }
        break;
      case 'weightedAverage':
        if (weights === undefined || b === undefined) {
          break;
        }
        for (let w = 0; w < weekCount; w += 1) {
          const value = values[base + w] as number;
          const weight = weights[base + w] as number;
          if (value === value && weight === weight) {
            a[w] = (a[w] as number) + value * weight;
            b[w] = (b[w] as number) + weight;
            n[w] = (n[w] as number) + 1;
          }
        }
        break;
    }
  }
  return { rule, a, b, n };
}

/** Merges the weeks `[lo, hi)` of the partials and finalizes; null when there is no data. */
export function finalizeRange(partials: WeeklyPartials, lo: number, hi: number): number | null {
  const { rule, a, b, n } = partials;
  let count = 0;
  let total = rule === 'min' ? Infinity : rule === 'max' ? -Infinity : 0;
  let weight = 0;
  for (let w = lo; w < hi; w += 1) {
    const seen = n[w] as number;
    if (seen === 0) {
      continue;
    }
    count += seen;
    const value = a[w] as number;
    if (rule === 'min') {
      if (value < total) {
        total = value;
      }
    } else if (rule === 'max') {
      if (value > total) {
        total = value;
      }
    } else {
      total += value;
    }
    if (b !== undefined) {
      weight += b[w] as number;
    }
  }
  if (count === 0) {
    return null;
  }
  switch (rule) {
    case 'sum':
    case 'min':
    case 'max':
      return total;
    case 'average':
      return total / count;
    case 'weightedAverage':
      return weight === 0 ? null : total / weight;
  }
}

/** The final value of each week, NaN where there is no data. */
export function finalizeWeeks(partials: WeeklyPartials): Float64Array {
  const weeks = partials.n.length;
  const out = new Float64Array(weeks);
  for (let w = 0; w < weeks; w += 1) {
    out[w] = finalizeRange(partials, w, w + 1) ?? Number.NaN;
  }
  return out;
}

/**
 * The hot loop of the fast path: totals and counts per week over the scoped rows. Eight rows
 * are folded per pass over the weeks, so each week's total is read and written an eighth as
 * often. Nulls (NaN) count as 0 in the total and 0 in the count.
 */
function sumRows(
  rows: Int32Array,
  weekCount: number,
  values: Float64Array,
  a: Float64Array,
  n: Int32Array,
): void {
  let r = 0;
  for (; r + 8 <= rows.length; r += 8) {
    const b0 = (rows[r] as number) * weekCount;
    const b1 = (rows[r + 1] as number) * weekCount;
    const b2 = (rows[r + 2] as number) * weekCount;
    const b3 = (rows[r + 3] as number) * weekCount;
    const b4 = (rows[r + 4] as number) * weekCount;
    const b5 = (rows[r + 5] as number) * weekCount;
    const b6 = (rows[r + 6] as number) * weekCount;
    const b7 = (rows[r + 7] as number) * weekCount;
    for (let w = 0; w < weekCount; w += 1) {
      const v0 = values[b0 + w] as number;
      const v1 = values[b1 + w] as number;
      const v2 = values[b2 + w] as number;
      const v3 = values[b3 + w] as number;
      const v4 = values[b4 + w] as number;
      const v5 = values[b5 + w] as number;
      const v6 = values[b6 + w] as number;
      const v7 = values[b7 + w] as number;
      a[w] =
        (a[w] as number) +
        ((v0 === v0 ? v0 : 0) +
          (v1 === v1 ? v1 : 0) +
          (v2 === v2 ? v2 : 0) +
          (v3 === v3 ? v3 : 0)) +
        ((v4 === v4 ? v4 : 0) + (v5 === v5 ? v5 : 0) + (v6 === v6 ? v6 : 0) + (v7 === v7 ? v7 : 0));
      n[w] =
        (n[w] as number) +
        ((v0 === v0 ? 1 : 0) + (v1 === v1 ? 1 : 0) + (v2 === v2 ? 1 : 0) + (v3 === v3 ? 1 : 0)) +
        ((v4 === v4 ? 1 : 0) + (v5 === v5 ? 1 : 0) + (v6 === v6 ? 1 : 0) + (v7 === v7 ? 1 : 0));
    }
  }
  for (; r < rows.length; r += 1) {
    const base = (rows[r] as number) * weekCount;
    for (let w = 0; w < weekCount; w += 1) {
      const value = values[base + w] as number;
      if (value === value) {
        a[w] = (a[w] as number) + value;
        n[w] = (n[w] as number) + 1;
      }
    }
  }
}
