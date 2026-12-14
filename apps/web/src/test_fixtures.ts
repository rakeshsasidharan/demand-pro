/**
 * Plain data shared by the jsdom tests (`test_utils.tsx`) and the Playwright browser tests
 * (`e2e/`). It must stay free of DOM, React and test-runner imports so both can load it.
 */

export const PLANNER = { email: 'pat@example.test', role: 'planner' } as const;
export const ADMIN = { email: 'ada@example.test', role: 'admin' } as const;

export const WORKSHEET = {
  id: '7',
  name: 'Demand review',
  rowDimensionIds: ['1'],
  slicerDimensionIds: [],
  measureIds: ['2'],
  horizon: { startPeriodId: '3', endPeriodId: '4' },
  defaultView: { rowDepths: { '1': 1 }, timeDepth: 2 },
  hideNonDimensionedMeasures: false,
};
