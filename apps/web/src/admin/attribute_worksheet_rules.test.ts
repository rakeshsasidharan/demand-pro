import { describe, expect, it } from 'vitest';
import { ATTRIBUTE_MODEL, ATTRIBUTE_WORKSHEET } from './attribute_admin_test_support';
import {
  attributeDraftToPayload,
  availableRowOptions,
  checkAttributeWorksheetDraft,
  chosenDimensionIds,
  draftFromAttributeWorksheet,
  emptyAttributeWorksheetDraft,
  isNotByDimension,
  rowDimensionOrder,
  rowOptionsById,
  withRows,
  type AttributeWorksheetContext,
} from './attribute_worksheet_rules';

const CONTEXT: AttributeWorksheetContext = {
  dimensions: ATTRIBUTE_MODEL.dimensions,
  cubes: ATTRIBUTE_MODEL.cubes,
  measures: ATTRIBUTE_MODEL.measures,
  periods: [
    { id: '902', name: 'Jan 2026', levelIndex: 3, startDate: '2025-12-29', endDate: '2026-01-25' },
    { id: '903', name: 'Feb 2026', levelIndex: 3, startDate: '2026-01-26', endDate: '2026-02-22' },
  ],
};

const valid = () => draftFromAttributeWorksheet(ATTRIBUTE_WORKSHEET);

describe('drafts', () => {
  it('round-trips a worksheet to the request body', () => {
    expect(attributeDraftToPayload(valid())).toEqual({
      name: 'Hardware demand',
      rows: ATTRIBUTE_WORKSHEET.rows,
      measureIds: ['70'],
      horizon: { startPeriodId: '902', endPeriodId: '903' },
      defaultView: { rowDepth: 2, timeDepth: 3 },
      hideNonDimensionedMeasures: false,
    });
  });

  it('starts empty with one row level and months', () => {
    expect(emptyAttributeWorksheetDraft()).toMatchObject({ rows: [], rowDepth: 1, timeDepth: 3 });
  });
});

describe('row options', () => {
  it('names every main item and attribute', () => {
    const options = rowOptionsById(CONTEXT.dimensions);
    expect(options.get('10')).toMatchObject({ name: 'Server Type', isMainItem: true });
    expect(options.get('21')).toMatchObject({ name: 'Region', dimensionName: 'Site' });
    expect(options.has('9')).toBe(false);
  });

  it('offers only the dimensions of the chosen measures’ cubes, main item first, without used rows', () => {
    expect(availableRowOptions({ rows: [], measureIds: [] }, CONTEXT)).toEqual([]);
    const pricing = availableRowOptions({ rows: [], measureIds: ['71'] }, CONTEXT);
    expect(pricing.map((group) => group.dimensionName)).toEqual(['Server']);
    expect(pricing[0]?.options.map((option) => option.name)).toEqual([
      'Server Type',
      'Family',
      'Vendor',
    ]);
    const demand = availableRowOptions(
      { rows: [{ dimensionId: '1', attributeId: '11' }], measureIds: ['70'] },
      CONTEXT,
    );
    expect(demand.map((group) => group.dimensionName)).toEqual(['Server', 'Site']);
    expect(demand[0]?.options.map((option) => option.name)).toEqual(['Server Type', 'Vendor']);
  });

  it('collects the chosen measures’ dimensions in cube order', () => {
    expect(chosenDimensionIds(['71', '70'], CONTEXT)).toEqual(['1', '2']);
  });

  it('orders dimensions by first use on the rows', () => {
    expect(
      rowDimensionOrder([
        { dimensionId: '2', attributeId: '21' },
        { dimensionId: '1', attributeId: '11' },
        { dimensionId: '2', attributeId: '20' },
      ]),
    ).toEqual(['2', '1']);
  });

  it('says when a measure’s cube lacks a row dimension (D15)', () => {
    const price = ATTRIBUTE_MODEL.measures[1] as (typeof ATTRIBUTE_MODEL.measures)[number];
    expect(isNotByDimension(price, '2', CONTEXT.cubes)).toBe(true);
    expect(isNotByDimension(price, '1', CONTEXT.cubes)).toBe(false);
  });
});

describe('withRows', () => {
  const rows = ATTRIBUTE_WORKSHEET.rows;
  it('keeps a fully expanded worksheet fully expanded', () => {
    expect(withRows({ rows: rows.slice(0, 2), rowDepth: 2 }, rows).rowDepth).toBe(3);
  });
  it('keeps a partial depth and clamps it when rows go', () => {
    expect(withRows({ rows, rowDepth: 1 }, rows.slice(0, 2)).rowDepth).toBe(1);
    expect(withRows({ rows, rowDepth: 2 }, rows.slice(0, 1)).rowDepth).toBe(1);
  });
});

describe('checkAttributeWorksheetDraft', () => {
  it('accepts a valid worksheet and gives its body', () => {
    const check = checkAttributeWorksheetDraft(valid(), CONTEXT);
    expect(check.problems).toEqual([]);
    expect(check.payload?.rows).toHaveLength(3);
  });

  it('needs a name, rows, measures and a horizon', () => {
    const check = checkAttributeWorksheetDraft(emptyAttributeWorksheetDraft(), CONTEXT);
    expect(check.payload).toBeUndefined();
    expect(check.problems.join(' ')).toMatch(/name/);
    expect(check.problems.join(' ')).toMatch(/at least one row attribute/);
    expect(check.problems.join(' ')).toMatch(/at least one measure/);
  });

  it('refuses a row dimension none of the chosen measures’ cubes has', () => {
    const check = checkAttributeWorksheetDraft(
      {
        ...valid(),
        measureIds: ['71'],
        rows: [{ dimensionId: '2', attributeId: '21' }],
        rowDepth: 1,
      },
      CONTEXT,
    );
    expect(check.problems).toContain(
      "None of the chosen measures' cubes has Site. Choose a measure of a cube that has it, or remove its row attributes.",
    );
  });

  it('needs a cube with every row dimension', () => {
    const check = checkAttributeWorksheetDraft(
      {
        ...valid(),
        measureIds: ['71'],
        rows: [
          { dimensionId: '1', attributeId: '11' },
          { dimensionId: '2', attributeId: '21' },
        ],
        rowDepth: 2,
      },
      CONTEXT,
    );
    expect(check.problems).toContain(
      'At least one chosen measure must be on a cube that has every row dimension.',
    );
  });

  it('refuses unknown or repeated row attributes, a deep row depth and a backwards horizon', () => {
    const check = checkAttributeWorksheetDraft(
      {
        ...valid(),
        rows: [
          { dimensionId: '1', attributeId: '11' },
          { dimensionId: '1', attributeId: '11' },
          { dimensionId: '1', attributeId: '99' },
        ],
        rowDepth: 4,
        startPeriodId: '903',
        endPeriodId: '902',
      },
      CONTEXT,
    );
    expect(check.problems).toEqual(
      expect.arrayContaining([
        'Family is on the rows more than once.',
        'A row attribute no longer exists. Remove it from the rows.',
        'The default row depth must be All or one of the row attributes.',
        'The horizon ends before it starts.',
      ]),
    );
  });

  it('refuses missing periods and measures', () => {
    const check = checkAttributeWorksheetDraft(
      { ...valid(), measureIds: ['70', '99'], startPeriodId: 'x', endPeriodId: 'y', timeDepth: 5 },
      CONTEXT,
    );
    expect(check.problems).toEqual(
      expect.arrayContaining([
        'A chosen measure no longer exists.',
        'The first period of the horizon does not exist.',
        'The last period of the horizon does not exist.',
        'The default time depth must be between 1 and 4.',
      ]),
    );
  });
});
