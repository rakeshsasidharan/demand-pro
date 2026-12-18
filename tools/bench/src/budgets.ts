/**
 * The performance budgets of tech spec section 12. Every row of that table has an entry here,
 * with the id the benchmarks record results under.
 */
export type BudgetUnit = 'ms' | 'bytes' | 's';

export interface Budget {
  readonly id: string;
  readonly label: string;
  /** The largest value that meets the budget, in `unit`. */
  readonly limit: number;
  readonly unit: BudgetUnit;
  /** Where the number comes from: a server benchmark, the browser trace or a vitest benchmark. */
  readonly source: 'server' | 'client' | 'library';
  /**
   * Set when the budget cannot be measured in CI. The report lists it as "not measured" with
   * this reason, and it needs the product owner's recorded decision before the issue closes.
   */
  readonly notMeasurable?: string;
}

export const MIB = 1024 * 1024;

export const BUDGETS: readonly Budget[] = [
  {
    id: 'load_to_interactive',
    label: 'Load to interactive (warm API)',
    limit: 3000,
    unit: 'ms',
    source: 'client',
  },
  {
    id: 'metadata_payload',
    label: 'Metadata payload (members + intersections), compressed',
    limit: 2 * MIB,
    unit: 'bytes',
    source: 'server',
  },
  {
    id: 'row_projection',
    label: 'Row projection, fully expanded',
    limit: 75,
    unit: 'ms',
    source: 'library',
  },
  {
    id: 'expand_collapse',
    label: 'Expand/collapse to repaint',
    limit: 100,
    unit: 'ms',
    source: 'client',
  },
  {
    id: 'cells_query_cached_p95',
    label: 'cells/query per viewport, server p95 (cached scopes)',
    limit: 50,
    unit: 'ms',
    source: 'server',
  },
  {
    id: 'cells_query_cold_p95',
    label: 'cells/query per viewport, server p95 (cold)',
    limit: 150,
    unit: 'ms',
    source: 'server',
  },
  {
    id: 'leaf_edit_p95',
    label: 'Leaf edit round trip p95',
    limit: 300,
    unit: 'ms',
    source: 'server',
  },
  {
    id: 'spread_10k_p95',
    label: 'Spread edit of up to 10k leaf cells, round trip p95',
    limit: 300,
    unit: 'ms',
    source: 'server',
  },
  {
    id: 'spread_500k_p95',
    label: 'Spread edit of 500k leaf cells, round trip p95',
    limit: 2000,
    unit: 'ms',
    source: 'server',
  },
  {
    id: 'scroll_long_task',
    label: 'Scrolling: longest task in a 10 s trace',
    limit: 50,
    unit: 'ms',
    source: 'client',
  },
  {
    id: 'cold_start',
    label: 'Lambda cold start, including snapshot load and catch-up, at scale target',
    limit: 5000,
    unit: 'ms',
    source: 'server',
  },
  {
    id: 'idle_resume',
    label: 'First request after idle, including Aurora resume',
    limit: 25_000,
    unit: 'ms',
    source: 'server',
    notMeasurable:
      'The Aurora Serverless v2 resume from zero ACUs only exists in a deployed environment, and the scheduled run may not deploy. The waking-up screen that covers it is tested in #44. Measure it once after the first prod deploy.',
  },
  {
    id: 'model_change_snapshot',
    label: 'Model change to fresh snapshot',
    limit: 60_000,
    unit: 'ms',
    source: 'server',
  },
];

export function budgetOf(id: string): Budget | undefined {
  return BUDGETS.find((budget) => budget.id === id);
}

export function formatValue(value: number, unit: BudgetUnit): string {
  switch (unit) {
    case 'bytes':
      return value >= MIB ? `${(value / MIB).toFixed(2)} MiB` : `${(value / 1024).toFixed(1)} KiB`;
    case 's':
      return `${value.toFixed(2)} s`;
    case 'ms':
      return `${value.toFixed(value < 10 ? 2 : 0)} ms`;
  }
}
