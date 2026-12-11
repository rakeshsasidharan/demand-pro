import type { Dimension, MeasureDefinition } from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import {
  checkWorksheetDraft,
  draftFromWorksheet,
  draftToPayload,
  emptyWorksheetDraft,
  isNotDimensioned,
  planningDimensions,
  type Period,
  type WorksheetContext,
  type WorksheetDraft,
} from './worksheet_rules';

const dim = (id: string, name: string, kind: 'standard' | 'time' = 'standard'): Dimension => ({
  id,
  code: name.toUpperCase(),
  name,
  kind,
  levels:
    kind === 'time'
      ? [0, 1, 2, 3].map((depth) => ({ id: `${id}${depth}`, name: `T${depth}`, depth }))
      : [
          { id: `${id}1`, name: 'Group', depth: 0 },
          { id: `${id}2`, name: 'Item', depth: 1 },
        ],
});
const MEASURE: MeasureDefinition = {
  id: '70',
  code: 'UNITS',
  name: 'Units',
  cubeId: '5',
  displayOrder: 1,
  aggregation: { default: 'sum' },
  editable: true,
  spreadFallback: 'equal',
  numberFormat: { decimals: 0, thousandsSeparator: true, negativeStyle: 'minus', nullDisplay: '—' },
};
const periods: Period[] = [
  { id: '101', name: '2026', levelIndex: 1, startDate: '2025-12-29', endDate: '2027-01-03' },
  { id: '102', name: '2027', levelIndex: 1, startDate: '2027-01-04', endDate: '2028-01-02' },
];
const context: WorksheetContext = {
  dimensions: [dim('1', 'Product'), dim('2', 'Location'), dim('9', 'Time', 'time')],
  measures: [MEASURE],
  periods,
};
const valid = (patch: Partial<WorksheetDraft> = {}): WorksheetDraft => ({
  ...emptyWorksheetDraft(),
  name: 'Demand review',
  rowDimensionIds: ['1'],
  slicerDimensionIds: ['2'],
  measureIds: ['70'],
  startPeriodId: '101',
  endPeriodId: '102',
  rowDepths: { '1': 2 },
  ...patch,
});

describe('checkWorksheetDraft', () => {
  it('accepts a complete draft and builds the payload', () => {
    const result = checkWorksheetDraft(valid(), context);
    expect(result.problems).toEqual([]);
    expect(result.payload).toEqual({
      name: 'Demand review',
      rowDimensionIds: ['1'],
      slicerDimensionIds: ['2'],
      measureIds: ['70'],
      horizon: { startPeriodId: '101', endPeriodId: '102' },
      defaultView: { rowDepths: { '1': 2 }, timeDepth: 3 },
      hideNonDimensionedMeasures: false,
    });
  });

  it('asks for the pieces an empty draft lacks', () => {
    const result = checkWorksheetDraft(emptyWorksheetDraft(), context);
    expect(result.payload).toBeUndefined();
    expect(result.problems.join(' ')).toMatch(/at least one row dimension/);
    expect(result.problems.join(' ')).toMatch(/at least one measure/);
  });

  it('refuses a dimension that is both row and slicer, and the time dimension as a row', () => {
    expect(
      checkWorksheetDraft(valid({ slicerDimensionIds: ['1'] }), context).problems.join(' '),
    ).toMatch(/both a row dimension and a slicer/);
    expect(
      checkWorksheetDraft(
        valid({ rowDimensionIds: ['9'], rowDepths: { '9': 1 } }),
        context,
      ).problems.join(' '),
    ).toMatch(/time is always the column axis/);
  });

  it('keeps default depths within the levels of each dimension', () => {
    const result = checkWorksheetDraft(valid({ rowDepths: { '1': 3 } }), context);
    expect(result.problems.join(' ')).toMatch(/depth of Product must be between 1 and 2/);
    expect(checkWorksheetDraft(valid({ timeDepth: 5 }), context).problems.join(' ')).toMatch(
      /time depth/,
    );
  });

  it('checks the horizon against the configured periods', () => {
    expect(
      checkWorksheetDraft(valid({ startPeriodId: '102', endPeriodId: '101' }), context).problems,
    ).toEqual(['The horizon ends before it starts.']);
    expect(checkWorksheetDraft(valid({ endPeriodId: '999' }), context).problems.join(' ')).toMatch(
      /last period of the horizon does not exist/,
    );
    expect(checkWorksheetDraft(valid(), { ...context, periods: [] }).problems.join(' ')).toMatch(
      /Time has not been configured/,
    );
  });

  it('rejects an unknown measure', () => {
    expect(checkWorksheetDraft(valid({ measureIds: ['71'] }), context).problems.join(' ')).toMatch(
      /no longer exists/,
    );
  });
});

describe('helpers', () => {
  it('defaults a missing row depth to the top level in the payload', () => {
    const payload = draftToPayload(valid({ rowDepths: {} })) as {
      defaultView: { rowDepths: Record<string, number> };
    };
    expect(payload.defaultView.rowDepths).toEqual({ '1': 1 });
  });

  it('round-trips a stored worksheet into a draft', () => {
    const draft = draftFromWorksheet({
      id: '7',
      name: 'W',
      rowDimensionIds: ['1'],
      slicerDimensionIds: [],
      measureIds: ['70'],
      horizon: { startPeriodId: '101', endPeriodId: '102' },
      defaultView: { rowDepths: { '1': 2 }, timeDepth: 2 },
      hideNonDimensionedMeasures: true,
    });
    expect(draft).toMatchObject({ name: 'W', timeDepth: 2, hideNonDimensionedMeasures: true });
    expect(checkWorksheetDraft(draft, context).problems).toEqual([]);
  });

  it('lists only non-time dimensions for rows and slicers', () => {
    expect(planningDimensions(context.dimensions).map((d) => d.id)).toEqual(['1', '2']);
  });

  it('spots measures that are not defined over a row dimension (D15)', () => {
    const cubes = [{ id: '5', dimensionIds: ['1'] }];
    expect(isNotDimensioned(MEASURE, '2', cubes)).toBe(true);
    expect(isNotDimensioned(MEASURE, '1', cubes)).toBe(false);
  });
});
