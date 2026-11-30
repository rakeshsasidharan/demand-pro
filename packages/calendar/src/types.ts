export type TimeLevelKey = 'year' | 'quarter' | 'month' | 'week';
export type PeriodStatus = 'open' | 'closed';

export interface TimeLevelDefinition {
  key: TimeLevelKey;
  name: string;
  depth: number;
}

/** Fixed levels of the time dimension, top → leaf (D3). */
export const TIME_LEVELS: readonly TimeLevelDefinition[] = [
  { key: 'year', name: 'Year', depth: 0 },
  { key: 'quarter', name: 'Quarter', depth: 1 },
  { key: 'month', name: 'Month', depth: 2 },
  { key: 'week', name: 'Week', depth: 3 },
];

/** A generated period of the time dimension. */
export interface TimeMember {
  /** Stable, deterministic id such as `Y2026-Q1`; never changes when the horizon is extended. */
  id: string;
  code: string;
  name: string;
  level: TimeLevelKey;
  /** Index into {@link TIME_LEVELS}. */
  levelIndex: number;
  /** Undefined for years, the top of the generated hierarchy. */
  parentId?: string;
  /** First day, ISO date, inclusive. */
  startDate: string;
  /** Last day, ISO date, inclusive. */
  endDate: string;
  /** Derived from the period alone, so it is stable under horizon extension. */
  sortOrder: number;
  /** `closed` when the period ends on or before the closed-through date (D13). */
  status: PeriodStatus;
  isLeaf: boolean;
}

export type TimeIssueCode =
  | 'duplicate_id'
  | 'invalid_dates'
  | 'orphan'
  | 'wrong_parent_level'
  | 'year_has_parent'
  | 'childless_period'
  | 'leaf_flag_mismatch'
  | 'child_out_of_range'
  | 'parent_not_covered'
  | 'sibling_gap'
  | 'sibling_overlap'
  | 'sort_order_not_monotonic';

export interface TimeIssue {
  code: TimeIssueCode;
  /** The period at fault. */
  periodId: string;
  message: string;
}
