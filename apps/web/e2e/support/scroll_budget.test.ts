import { describe, expect, it } from 'vitest';
import { CI_BUDGET, STRICT_BUDGET, scrollBudget, scrollBudgetViolations } from './scroll_budget';

describe('scrollBudget', () => {
  it('is strict off CI', () => {
    expect(scrollBudget({})).toBe(STRICT_BUDGET);
    expect(scrollBudget({ CI: '' })).toBe(STRICT_BUDGET);
    expect(scrollBudget({ CI: 'false' })).toBe(STRICT_BUDGET);
  });

  it('uses the tolerance on CI', () => {
    expect(scrollBudget({ CI: 'true' })).toBe(CI_BUDGET);
    expect(scrollBudget({ CI: '1' })).toBe(CI_BUDGET);
  });
});

describe('scrollBudgetViolations', () => {
  it('rejects any task over 50 ms under the strict budget', () => {
    expect(scrollBudgetViolations([12, 49, 50], STRICT_BUDGET)).toEqual([]);
    expect(scrollBudgetViolations([12, 51], STRICT_BUDGET)).toEqual([51]);
  });

  it('allows a few tasks over 50 ms on CI, none over 150 ms', () => {
    expect(scrollBudgetViolations([59, 72, 127], CI_BUDGET)).toEqual([]);
    expect(scrollBudgetViolations([150, 20], CI_BUDGET)).toEqual([]);
    expect(scrollBudgetViolations([151], CI_BUDGET)).toEqual([151]);
  });

  it('fails on CI when too many tasks go over 50 ms', () => {
    expect(scrollBudgetViolations([52, 61, 64, 78], CI_BUDGET)).toEqual([52, 61, 64, 78]);
  });

  it('reports every task over 50 ms when the budget is broken, for the failure message', () => {
    expect(scrollBudgetViolations([30, 179, 60], CI_BUDGET)).toEqual([179, 60]);
  });
});
