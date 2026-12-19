/**
 * The scrolling budget of tech spec §12 is "no long task over 50 ms in a 10 s trace", measured
 * on a mid-range laptop and reported in design/benchmark-report.md. GitHub's shared runners are
 * several times slower than that and vary between runs, so on CI the trace only fails on a
 * clear regression: a task far over budget, or more than a few over it (#127). Off CI the
 * strict §12 budget applies.
 */
export interface ScrollBudget {
  /** No long task may be longer than this, in ms. */
  readonly maxTaskMs: number;
  /** How many long tasks may exceed {@link LONG_TASK_MS}. */
  readonly allowedOverBudget: number;
}

/** The §12 threshold for a long task while scrolling, in ms. */
export const LONG_TASK_MS = 50;

export const STRICT_BUDGET: ScrollBudget = { maxTaskMs: LONG_TASK_MS, allowedOverBudget: 0 };
export const CI_BUDGET: ScrollBudget = { maxTaskMs: 150, allowedOverBudget: 3 };

/** The budget for this run: the CI tolerance when `CI` is set, the strict budget otherwise. */
export function scrollBudget(env: Readonly<Record<string, string | undefined>>): ScrollBudget {
  return env['CI'] === undefined || env['CI'] === '' || env['CI'] === 'false'
    ? STRICT_BUDGET
    : CI_BUDGET;
}

/** The long tasks that break `budget`; empty when the trace is within it. */
export function scrollBudgetViolations(
  longTasks: readonly number[],
  budget: ScrollBudget,
): number[] {
  const tooLong = longTasks.filter((duration) => duration > budget.maxTaskMs);
  const overBudget = longTasks.filter((duration) => duration > LONG_TASK_MS);
  return tooLong.length > 0 || overBudget.length > budget.allowedOverBudget ? overBudget : [];
}
