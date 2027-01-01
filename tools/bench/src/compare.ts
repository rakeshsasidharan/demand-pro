import { BUDGETS, type Budget } from './budgets';
import type { BenchResult } from './results';

/**
 * A result may be this much worse than the stored baseline before the nightly job fails, so a
 * noisy runner does not raise false alarms but a real regression does.
 */
export const REGRESSION_FACTOR = 1.25;
/** Below this many ms or bytes of change, a regression is noise whatever the ratio. */
const NOISE_FLOOR: Record<Budget['unit'], number> = { ms: 5, bytes: 10 * 1024, s: 0.005 };

export type Verdict = 'met' | 'over_budget' | 'regressed' | 'not_measured' | 'not_measurable';

export interface Finding {
  readonly budget: Budget;
  readonly verdict: Verdict;
  readonly result?: BenchResult;
  readonly baseline?: number;
}

export type Baseline = Readonly<Record<string, number>>;

export function evaluate(
  results: ReadonlyMap<string, BenchResult>,
  baseline: Baseline = {},
  budgets: readonly Budget[] = BUDGETS,
): Finding[] {
  return budgets.map((budget): Finding => {
    const result = results.get(budget.id);
    const previous = baseline[budget.id];
    if (result === undefined) {
      return {
        budget,
        verdict: budget.notMeasurable === undefined ? 'not_measured' : 'not_measurable',
      };
    }
    if (result.value > budget.limit) {
      return {
        budget,
        verdict: 'over_budget',
        result,
        ...(previous === undefined ? {} : { baseline: previous }),
      };
    }
    if (
      previous !== undefined &&
      result.value > previous * REGRESSION_FACTOR &&
      result.value - previous > NOISE_FLOOR[budget.unit]
    ) {
      return { budget, verdict: 'regressed', result, baseline: previous };
    }
    return {
      budget,
      verdict: 'met',
      result,
      ...(previous === undefined ? {} : { baseline: previous }),
    };
  });
}

/** The findings that fail the nightly job: over a budget, regressed, or not measured at all. */
export function failures(findings: readonly Finding[], requireAll: boolean): Finding[] {
  return findings.filter(
    (finding) =>
      finding.verdict === 'over_budget' ||
      finding.verdict === 'regressed' ||
      (requireAll && finding.verdict === 'not_measured'),
  );
}
