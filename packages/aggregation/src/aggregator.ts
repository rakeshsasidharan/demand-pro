/**
 * A mergeable aggregator (tech spec §6.2).
 *
 * `P` is the partial state of a reduction. States are **never mutated**: `add` and `merge`
 * return new states, so one state can safely be reused or shared between reductions.
 *
 * - `add` folds in one input. A `null` value means *missing*, not zero (§6.1 rule 4).
 * - `merge(a, b)` combines the states of two disjoint groups. For unordered aggregators it is
 *   associative and commutative, so any partition of the inputs gives the same result as a
 *   single pass. For ordered aggregators `a` must cover inputs that come **before** those
 *   of `b` in dimension order, and merging is associative but not commutative.
 */
export interface Aggregator<P = unknown> {
  /** Rule name for built-ins, registry key for custom aggregators. */
  readonly id: string;
  init(): P;
  add(state: P, value: number | null, weight?: number | null): P;
  merge(a: P, b: P): P;
  finalize(state: P): number | null;
  /** First and last need positional inputs: the engine must feed them in dimension order. */
  readonly ordered: boolean;
  /**
   * f(k·x) = k·f(x) for k ≥ 0 (scaling the values, not the weights). Required for a measure
   * to be spread (§7), because a spread scales leaves proportionally.
   */
  readonly homogeneous: boolean;
}

/** An aggregator whose state type has been erased, as stored in a registry. */
export type AnyAggregator = Aggregator;

/** Erases the state type of an aggregator so it can be stored in a registry. */
export function defineAggregator<P>(aggregator: Aggregator<P>): AnyAggregator {
  return aggregator as unknown as AnyAggregator;
}

/** A measure's aggregation is invalid. Raised when a measure is validated, not at query time. */
export class AggregationConfigError extends Error {
  public readonly issues: readonly AggregationConfigIssue[];

  public constructor(issues: readonly AggregationConfigIssue[]) {
    super(issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
    this.name = 'AggregationConfigError';
    this.issues = issues;
  }
}

export type AggregationConfigIssueCode =
  | 'unknown_custom_aggregator'
  | 'missing_custom_aggregator'
  | 'not_homogeneous'
  | 'missing_weight_measure'
  | 'unknown_dimension'
  | 'order_incomplete'
  | 'order_duplicate';

export interface AggregationConfigIssue {
  readonly code: AggregationConfigIssueCode;
  readonly path: readonly (string | number)[];
  readonly message: string;
}

/** Rejects NaN and infinities: stored values are finite `numeric` columns. */
export function assertFiniteInput(value: number, what: string): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${what} must be a finite number, got ${value}`);
  }
}
