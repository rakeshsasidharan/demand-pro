import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  AttributeDimensionSchema,
  AttributeMeasureSchema,
  AttributeWorksheetSchema,
  MAX_ATTRIBUTES_PER_DIMENSION,
  MainItemSchema,
  RowPathSchema,
  codeFromName,
} from './attribute_model';

describe('codeFromName', () => {
  it('follows the code rule of D31', () => {
    expect(codeFromName('Altos Computing')).toBe('ALTOS-COMPUTING');
    expect(codeFromName('  a / b -- c!  ')).toBe('A-B-C');
    expect(codeFromName('Turin 1S 64-core')).toBe('TURIN-1S-64-CORE');
    expect(codeFromName('!!')).toBe('');
    expect(codeFromName('Δ')).toBe('');
  });

  it('gives upper case letters, digits and single inner dashes only (property)', () => {
    fc.assert(
      fc.property(fc.string(), (name) => {
        const code = codeFromName(name);
        expect(code).toMatch(/^([A-Z0-9]+(-[A-Z0-9]+)*)?$/);
        expect(codeFromName(code)).toBe(code);
      }),
    );
  });
});

const worksheet = {
  id: '1',
  name: 'Plan',
  rows: [
    { dimensionId: '1', attributeId: '2' },
    { dimensionId: '1', attributeId: '3' },
  ],
  measureIds: ['1'],
  horizon: { startPeriodId: '1', endPeriodId: '2' },
  defaultView: { rowDepth: 1, timeDepth: 1 },
  hideNonDimensionedMeasures: false,
};

describe('attribute model schemas', () => {
  it('accepts a worksheet grouped by attributes, with a depth up to the row count', () => {
    expect(AttributeWorksheetSchema.safeParse(worksheet).success).toBe(true);
    expect(
      AttributeWorksheetSchema.safeParse({
        ...worksheet,
        defaultView: { rowDepth: 2, timeDepth: 0 },
      }).success,
    ).toBe(true);
  });

  it('rejects repeated attributes, too deep a view, no rows and more than 10 rows', () => {
    const rows = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ dimensionId: '1', attributeId: String(i) }));
    expect(
      AttributeWorksheetSchema.safeParse({
        ...worksheet,
        rows: [worksheet.rows[0], worksheet.rows[0]],
      }).success,
    ).toBe(false);
    expect(
      AttributeWorksheetSchema.safeParse({
        ...worksheet,
        defaultView: { rowDepth: 3, timeDepth: 0 },
      }).success,
    ).toBe(false);
    expect(AttributeWorksheetSchema.safeParse({ ...worksheet, rows: [] }).success).toBe(false);
    expect(AttributeWorksheetSchema.safeParse({ ...worksheet, rows: rows(11) }).success).toBe(
      false,
    );
    expect(
      AttributeWorksheetSchema.safeParse({
        ...worksheet,
        rows: rows(10),
        defaultView: { rowDepth: 10, timeDepth: 0 },
      }).success,
    ).toBe(true);
    expect(
      AttributeWorksheetSchema.safeParse({ ...worksheet, measureIds: ['1', '1'] }).success,
    ).toBe(false);
  });

  it('keeps the rules of measures but not editable levels', () => {
    const measure = {
      id: '1',
      code: 'UNITS',
      name: 'Units',
      cubeId: '1',
      displayOrder: 0,
      aggregation: { default: 'sum' },
      editable: true,
      spreadFallback: 'equal',
      numberFormat: {
        decimals: 0,
        thousandsSeparator: true,
        negativeStyle: 'minus',
        nullDisplay: '—',
      },
    };
    expect(AttributeMeasureSchema.safeParse(measure).success).toBe(true);
    expect(AttributeMeasureSchema.safeParse({ ...measure, editableLevels: {} }).success).toBe(
      false,
    );
    expect(
      AttributeMeasureSchema.safeParse({ ...measure, aggregation: { default: 'weightedAverage' } })
        .success,
    ).toBe(false);
  });

  it('limits a dimension to 50 attributes and describes main items and row paths', () => {
    const attribute = (n: number) => ({
      id: String(n),
      dimensionId: '1',
      code: `A${String(n)}`,
      name: `A${String(n)}`,
    });
    const dimension = (count: number) => ({
      id: '1',
      code: 'P',
      name: 'P',
      kind: 'standard',
      mainItem: { attributeId: '99', name: 'Item' },
      attributes: Array.from({ length: count }, (_, n) => attribute(n)),
    });
    expect(
      AttributeDimensionSchema.safeParse(dimension(MAX_ATTRIBUTES_PER_DIMENSION)).success,
    ).toBe(true);
    expect(
      AttributeDimensionSchema.safeParse(dimension(MAX_ATTRIBUTES_PER_DIMENSION + 1)).success,
    ).toBe(false);
    expect(
      MainItemSchema.safeParse({
        id: '1',
        dimensionId: '1',
        code: 'X',
        name: 'X',
        sortOrder: 0,
        values: { '2': '3' },
      }).success,
    ).toBe(true);
    expect(RowPathSchema.safeParse([]).success).toBe(true);
    expect(RowPathSchema.safeParse([{ attributeId: '1', valueId: '2' }]).success).toBe(true);
    expect(RowPathSchema.safeParse([{ attributeId: '1' }]).success).toBe(false);
  });
});
