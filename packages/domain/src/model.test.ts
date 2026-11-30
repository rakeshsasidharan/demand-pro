import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  CubeSchema,
  DimensionSchema,
  MAX_DIMENSION_LEVELS,
  MeasureDefinitionSchema,
  MemberSchema,
  ScenarioSchema,
  TimeConfigurationSchema,
  WorksheetSchema,
  createMeasureDefinitionSchema,
  validateMeasureAgainstCube,
} from './index';
import { consensusMeasure, demandCube, demandWorksheet, productDimension } from './fixtures';

function issuesOf(schema: z.ZodType, value: unknown): { path: string; message: string }[] {
  const result = schema.safeParse(value);
  if (result.success) return [];
  return result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
}

describe('DimensionSchema', () => {
  it('accepts a valid dimension', () => {
    expect(DimensionSchema.parse(productDimension)).toEqual(productDimension);
  });

  const levels = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `l${i}`, name: `L${i}`, depth: i }));

  it('accepts exactly 10 levels', () => {
    const dim = { ...productDimension, levels: levels(MAX_DIMENSION_LEVELS) };
    expect(DimensionSchema.safeParse(dim).success).toBe(true);
  });

  it('rejects more than 10 levels with a path-specific message', () => {
    const dim = { ...productDimension, levels: levels(11) };
    expect(issuesOf(DimensionSchema, dim)).toEqual([
      { path: 'levels', message: 'must have between 1 and 10 levels' },
    ]);
  });

  it('rejects zero levels on a standard dimension', () => {
    expect(issuesOf(DimensionSchema, { ...productDimension, levels: [] })[0]?.path).toBe('levels');
  });

  it('requires exactly 4 levels on the time dimension', () => {
    const time = { ...productDimension, kind: 'time' as const };
    expect(issuesOf(DimensionSchema, { ...time, levels: levels(3) })[0]?.message).toMatch(
      /exactly 4/,
    );
    expect(DimensionSchema.safeParse({ ...time, levels: levels(4) }).success).toBe(true);
  });

  it('rejects duplicate level ids and non-increasing depths', () => {
    const dim = {
      ...productDimension,
      levels: [
        { id: 'a', name: 'A', depth: 0 },
        { id: 'a', name: 'B', depth: 0 },
      ],
    };
    expect(issuesOf(DimensionSchema, dim).map((i) => i.path)).toEqual([
      'levels.1.id',
      'levels.1.depth',
    ]);
  });

  it('rejects unknown properties and empty names', () => {
    expect(DimensionSchema.safeParse({ ...productDimension, extra: 1 }).success).toBe(false);
    expect(issuesOf(DimensionSchema, { ...productDimension, name: '' })[0]?.path).toBe('name');
  });
});

describe('MemberSchema', () => {
  const root = {
    id: '1',
    dimensionId: 'dim-product',
    code: 'ALL',
    name: 'All',
    levelId: 'lvl-cat',
    sortOrder: 0,
    isLeaf: false,
  };

  it('accepts a root without parent and a child with attributes', () => {
    expect(MemberSchema.safeParse(root).success).toBe(true);
    expect(
      MemberSchema.safeParse({
        ...root,
        id: '2',
        parentId: '1',
        attributes: { colour: 'red', weight: 2, active: true, note: null },
      }).success,
    ).toBe(true);
  });

  it('rejects non-scalar attributes with the attribute path', () => {
    expect(issuesOf(MemberSchema, { ...root, attributes: { bad: { a: 1 } } })[0]?.path).toBe(
      'attributes.bad',
    );
  });

  it('rejects missing required fields', () => {
    const rest: Partial<typeof root> = { ...root };
    delete rest.levelId;
    expect(issuesOf(MemberSchema, rest)[0]?.path).toBe('levelId');
  });
});

describe('CubeSchema', () => {
  it('accepts a cube and rejects empty or duplicate dimensions', () => {
    expect(CubeSchema.safeParse(demandCube).success).toBe(true);
    expect(CubeSchema.safeParse({ ...demandCube, dimensionIds: [] }).success).toBe(false);
    expect(issuesOf(CubeSchema, { ...demandCube, dimensionIds: ['a', 'b', 'a'] })[0]?.path).toBe(
      'dimensionIds.2',
    );
  });
});

describe('MeasureDefinitionSchema', () => {
  it('accepts a minimal measure', () => {
    expect(MeasureDefinitionSchema.safeParse(consensusMeasure).success).toBe(true);
  });

  it('defaults nullDisplay to an em dash', () => {
    const numberFormat: Partial<typeof consensusMeasure.numberFormat> = {
      ...consensusMeasure.numberFormat,
    };
    delete numberFormat.nullDisplay;
    const parsed = MeasureDefinitionSchema.parse({ ...consensusMeasure, numberFormat });
    expect(parsed.numberFormat.nullDisplay).toBe('—');
  });

  it('requires weightMeasureId for a weightedAverage default', () => {
    const measure = { ...consensusMeasure, aggregation: { default: 'weightedAverage' } };
    expect(issuesOf(MeasureDefinitionSchema, measure)).toEqual([
      {
        path: 'aggregation.weightMeasureId',
        message: 'weightMeasureId is required when any aggregation rule is weightedAverage',
      },
    ]);
  });

  it('requires weightMeasureId when only an override is weightedAverage', () => {
    const measure = {
      ...consensusMeasure,
      aggregation: {
        default: 'sum',
        overrides: [{ dimensionId: 'dim-product', rule: 'weightedAverage' }],
      },
    };
    expect(issuesOf(MeasureDefinitionSchema, measure)[0]?.path).toBe('aggregation.weightMeasureId');
    expect(
      MeasureDefinitionSchema.safeParse({
        ...measure,
        aggregation: { ...measure.aggregation, weightMeasureId: 'm-other' },
      }).success,
    ).toBe(true);
  });

  it('requires customAggregator for the custom rule', () => {
    const measure = { ...consensusMeasure, aggregation: { default: 'custom' } };
    expect(issuesOf(MeasureDefinitionSchema, measure)[0]?.path).toBe(
      'aggregation.customAggregator',
    );
  });

  it('rejects duplicate overrides and duplicate order entries', () => {
    const measure = {
      ...consensusMeasure,
      aggregation: {
        default: 'sum',
        overrides: [
          { dimensionId: 'd', rule: 'max' },
          { dimensionId: 'd', rule: 'min' },
        ],
        order: ['a', 'a'],
      },
    };
    expect(issuesOf(MeasureDefinitionSchema, measure).map((i) => i.path)).toEqual([
      'aggregation.overrides.1.dimensionId',
      'aggregation.order.1',
    ]);
  });

  it('rejects an unknown aggregation rule, bad decimals and min > max', () => {
    expect(
      issuesOf(MeasureDefinitionSchema, {
        ...consensusMeasure,
        aggregation: { default: 'median' },
      })[0]?.path,
    ).toBe('aggregation.default');
    expect(
      issuesOf(MeasureDefinitionSchema, {
        ...consensusMeasure,
        numberFormat: { ...consensusMeasure.numberFormat, decimals: 7 },
      })[0]?.path,
    ).toBe('numberFormat.decimals');
    expect(
      issuesOf(MeasureDefinitionSchema, { ...consensusMeasure, validation: { min: 5, max: 1 } })[0]
        ?.path,
    ).toBe('validation.min');
  });
});

describe('validateMeasureAgainstCube', () => {
  const context = {
    cube: demandCube,
    timeDimensionId: 'dim-time',
    cubeMeasureIds: ['m-consensus', 'm-weight'],
  };

  it('accepts a measure that fits its cube', () => {
    const measure = {
      ...consensusMeasure,
      aggregation: {
        default: 'weightedAverage' as const,
        weightMeasureId: 'm-weight',
        overrides: [{ dimensionId: 'dim-time', rule: 'last' as const }],
        order: ['dim-location', 'dim-product', 'dim-time'],
      },
    };
    expect(validateMeasureAgainstCube(measure, context)).toEqual([]);
    expect(createMeasureDefinitionSchema(context).safeParse(measure).success).toBe(true);
  });

  it('rejects overrides referencing dimensions outside the cube', () => {
    const measure = {
      ...consensusMeasure,
      aggregation: {
        default: 'sum' as const,
        overrides: [{ dimensionId: 'dim-x', rule: 'max' as const }],
      },
    };
    expect(validateMeasureAgainstCube(measure, context)[0]?.path).toEqual([
      'aggregation',
      'overrides',
      0,
      'dimensionId',
    ]);
  });

  it('requires order to cover each dimension, including time, exactly once', () => {
    const missing = {
      ...consensusMeasure,
      aggregation: { default: 'sum' as const, order: ['dim-product', 'dim-location'] },
    };
    expect(validateMeasureAgainstCube(missing, context)).toEqual([
      { path: ['aggregation', 'order'], message: 'order must include dimension "dim-time"' },
    ]);
    const foreign = {
      ...consensusMeasure,
      aggregation: {
        default: 'sum' as const,
        order: ['dim-product', 'dim-location', 'dim-time', 'dim-x'],
      },
    };
    expect(validateMeasureAgainstCube(foreign, context)[0]?.path).toEqual([
      'aggregation',
      'order',
      3,
    ]);
    const duplicate = {
      ...consensusMeasure,
      aggregation: {
        default: 'sum' as const,
        order: ['dim-product', 'dim-location', 'dim-time', 'dim-time'],
      },
    };
    expect(issuesOf(createMeasureDefinitionSchema(context), duplicate).map((i) => i.path)).toEqual([
      'aggregation.order.3',
    ]);
  });

  it('requires the weight measure to be in the same cube and not itself', () => {
    const base = { ...consensusMeasure.aggregation, default: 'weightedAverage' as const };
    expect(
      validateMeasureAgainstCube(
        { ...consensusMeasure, aggregation: { ...base, weightMeasureId: 'm-elsewhere' } },
        context,
      )[0]?.message,
    ).toMatch(/not in cube/);
    expect(
      validateMeasureAgainstCube(
        { ...consensusMeasure, aggregation: { ...base, weightMeasureId: 'm-consensus' } },
        context,
      )[0]?.message,
    ).toMatch(/own weight/);
  });

  it('rejects a measure of a different cube and editableLevels for foreign dimensions', () => {
    const measure = {
      ...consensusMeasure,
      cubeId: 'cube-other',
      editableLevels: { 'dim-x': ['l'] },
    };
    expect(validateMeasureAgainstCube(measure, context).map((i) => i.path)).toEqual([
      ['cubeId'],
      ['editableLevels', 'dim-x'],
    ]);
  });
});

describe('TimeConfigurationSchema', () => {
  const iso = {
    type: 'gregorian_iso',
    weekStartDay: 1,
    horizonStartYear: 2024,
    horizonEndYear: 2027,
  };

  it('accepts ISO and fiscal configurations', () => {
    expect(TimeConfigurationSchema.safeParse(iso).success).toBe(true);
    expect(
      TimeConfigurationSchema.safeParse({
        ...iso,
        type: 'fiscal_445',
        weekStartDay: 7,
        fiscalYearStart: { month: 2, weekday: 7 },
        closedThrough: '2025-06-29',
      }).success,
    ).toBe(true);
  });

  it('requires fiscalYearStart for fiscal types and forbids it for ISO', () => {
    expect(issuesOf(TimeConfigurationSchema, { ...iso, type: 'fiscal_454' })[0]?.path).toBe(
      'fiscalYearStart',
    );
    expect(
      issuesOf(TimeConfigurationSchema, { ...iso, fiscalYearStart: { month: 1, weekday: 1 } })[0]
        ?.path,
    ).toBe('fiscalYearStart');
  });

  it('rejects an inverted horizon, bad weekStartDay and invalid dates', () => {
    expect(issuesOf(TimeConfigurationSchema, { ...iso, horizonEndYear: 2020 })[0]?.path).toBe(
      'horizonEndYear',
    );
    expect(issuesOf(TimeConfigurationSchema, { ...iso, weekStartDay: 3 }).length).toBeGreaterThan(
      0,
    );
    expect(
      issuesOf(TimeConfigurationSchema, { ...iso, closedThrough: '2025-02-30' })[0]?.path,
    ).toBe('closedThrough');
    expect(
      issuesOf(TimeConfigurationSchema, { ...iso, closedThrough: '06/01/2025' })[0]?.path,
    ).toBe('closedThrough');
  });
});

describe('WorksheetSchema', () => {
  it('accepts a valid worksheet', () => {
    expect(WorksheetSchema.safeParse(demandWorksheet).success).toBe(true);
  });

  it('rejects overlapping row and slicer dimensions', () => {
    expect(
      issuesOf(WorksheetSchema, { ...demandWorksheet, slicerDimensionIds: ['dim-product'] })[0]
        ?.path,
    ).toBe('slicerDimensionIds.0');
  });

  it('rejects duplicates, empty lists and depths for non-row dimensions', () => {
    expect(issuesOf(WorksheetSchema, { ...demandWorksheet, measureIds: ['a', 'a'] })[0]?.path).toBe(
      'measureIds.1',
    );
    expect(issuesOf(WorksheetSchema, { ...demandWorksheet, rowDimensionIds: [] })[0]?.path).toBe(
      'rowDimensionIds',
    );
    expect(
      issuesOf(WorksheetSchema, {
        ...demandWorksheet,
        defaultView: { rowDepths: { 'dim-x': 1 }, timeDepth: 0 },
      })[0]?.path,
    ).toBe('defaultView.rowDepths.dim-x');
  });
});

describe('ScenarioSchema', () => {
  it('accepts and rejects', () => {
    const scenario = { id: 's1', name: 'Baseline', isDefault: true, status: 'active' };
    expect(ScenarioSchema.safeParse(scenario).success).toBe(true);
    expect(issuesOf(ScenarioSchema, { ...scenario, status: 'weird' })[0]?.path).toBe('status');
  });
});
