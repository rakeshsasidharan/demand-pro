import { describe, expect, it } from 'vitest';
import {
  CopyScenarioSchema,
  CreateAttributeMeasureSchema,
  CreateAttributeWorksheetSchema,
  CreateCubeSchema,
  CreateDimensionSchema,
  CreateLevelSchema,
  CreateMeasureSchema,
  CreateMemberSchema,
  CreateWorksheetSchema,
  DbIdSchema,
  DeleteMemberQuerySchema,
  GenerateIntersectionsSchema,
  ReorderLevelsSchema,
  ReorderMembersSchema,
  UpdateAttributeMeasureSchema,
  UpdateAttributeWorksheetSchema,
  UpdateCubeSchema,
  UpdateDimensionSchema,
  UpdateMeasureSchema,
  UpdateMemberSchema,
  UpdateScenarioSchema,
  UpdateWorksheetSchema,
} from './admin';

const numberFormat = {
  decimals: 0,
  thousandsSeparator: true,
  negativeStyle: 'minus',
  nullDisplay: '—',
} as const;

describe('admin contracts', () => {
  it('accepts numeric ids only', () => {
    expect(DbIdSchema.safeParse('12').success).toBe(true);
    for (const bad of ['0', '012', 'abc', '1.5', '-1', '', '1234567890123456789']) {
      expect(DbIdSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('creates a dimension with 1 to 10 uniquely named levels, trimming text', () => {
    const parsed = CreateDimensionSchema.parse({
      code: ' PRODUCT ',
      name: ' Product ',
      levels: ['A', 'B'],
    });
    expect(parsed).toMatchObject({ code: 'PRODUCT', name: 'Product' });
    expect(CreateDimensionSchema.safeParse({ code: 'X', name: 'X', levels: [] }).success).toBe(
      false,
    );
    expect(
      CreateDimensionSchema.safeParse({
        code: 'X',
        name: 'X',
        levels: Array.from({ length: 11 }, (_, i) => `L${i}`),
      }).success,
    ).toBe(false);
    const duplicated = CreateDimensionSchema.safeParse({
      code: 'X',
      name: 'X',
      levels: ['Same', 'same'],
    });
    expect(duplicated.success).toBe(false);
  });

  it('rejects unknown fields and empty updates', () => {
    expect(
      CreateDimensionSchema.safeParse({ code: 'X', name: 'X', levels: ['A'], kind: 'time' })
        .success,
    ).toBe(false);
    expect(UpdateDimensionSchema.safeParse({}).success).toBe(false);
    expect(UpdateMemberSchema.safeParse({}).success).toBe(false);
    expect(UpdateCubeSchema.safeParse({}).success).toBe(false);
    expect(UpdateMeasureSchema.safeParse({}).success).toBe(false);
    expect(UpdateWorksheetSchema.safeParse({}).success).toBe(false);
    expect(UpdateScenarioSchema.safeParse({}).success).toBe(false);
    expect(UpdateDimensionSchema.safeParse({ name: 'Renamed' }).success).toBe(true);
  });

  it('bounds a level depth', () => {
    expect(CreateLevelSchema.safeParse({ name: 'L', depth: 0 }).success).toBe(true);
    expect(CreateLevelSchema.safeParse({ name: 'L', depth: 10 }).success).toBe(false);
    expect(CreateLevelSchema.safeParse({ name: 'L', depth: -1 }).success).toBe(false);
  });

  it('accepts scalar member attributes and null to clear them', () => {
    expect(
      CreateMemberSchema.safeParse({
        code: 'A',
        name: 'A',
        attributes: { a: 'x', b: 1, c: true, d: null },
      }).success,
    ).toBe(true);
    expect(
      CreateMemberSchema.safeParse({ code: 'A', name: 'A', attributes: { a: { nested: 1 } } })
        .success,
    ).toBe(false);
    expect(UpdateMemberSchema.safeParse({ attributes: null }).success).toBe(true);
  });

  it('reorders with a unique list of ids', () => {
    expect(ReorderMembersSchema.safeParse({ parentId: '1', memberIds: ['2', '3'] }).success).toBe(
      true,
    );
    expect(ReorderMembersSchema.safeParse({ parentId: '1', memberIds: ['2', '2'] }).success).toBe(
      false,
    );
    expect(ReorderMembersSchema.safeParse({ parentId: '1', memberIds: [] }).success).toBe(false);
  });

  it('reorders levels with a unique list of at most ten ids', () => {
    expect(ReorderLevelsSchema.safeParse({ levelIds: ['2', '3'] }).success).toBe(true);
    expect(ReorderLevelsSchema.safeParse({ levelIds: ['2', '2'] }).success).toBe(false);
    expect(ReorderLevelsSchema.safeParse({ levelIds: [] }).success).toBe(false);
    const eleven = Array.from({ length: 11 }, (_, index) => String(index + 1));
    expect(ReorderLevelsSchema.safeParse({ levelIds: eleven }).success).toBe(false);
  });

  it('turns the cascade query flag into a boolean', () => {
    expect(DeleteMemberQuerySchema.parse({}).cascade).toBe(false);
    expect(DeleteMemberQuerySchema.parse({ cascade: 'true' }).cascade).toBe(true);
    expect(DeleteMemberQuerySchema.safeParse({ cascade: 'yes' }).success).toBe(false);
  });

  it('needs at least one unique dimension for a cube', () => {
    expect(
      CreateCubeSchema.safeParse({ code: 'C', name: 'C', dimensionIds: ['1', '2'] }).success,
    ).toBe(true);
    expect(CreateCubeSchema.safeParse({ code: 'C', name: 'C', dimensionIds: [] }).success).toBe(
      false,
    );
    expect(
      CreateCubeSchema.safeParse({ code: 'C', name: 'C', dimensionIds: ['1', '1'] }).success,
    ).toBe(false);
    expect(UpdateCubeSchema.safeParse({ dimensionIds: ['1', '1'] }).success).toBe(false);
  });

  it('needs a non-empty selection per dimension to generate intersections', () => {
    expect(GenerateIntersectionsSchema.safeParse({ selections: [['1'], ['2', '3']] }).success).toBe(
      true,
    );
    expect(GenerateIntersectionsSchema.safeParse({ selections: [['1'], []] }).success).toBe(false);
    expect(GenerateIntersectionsSchema.safeParse({ selections: [] }).success).toBe(false);
  });

  it('validates a measure and lets an update clear optional parts with null', () => {
    const input = {
      code: 'UNITS',
      name: 'Units',
      cubeId: '1',
      aggregation: { default: 'sum' },
      numberFormat,
    };
    expect(CreateMeasureSchema.safeParse(input).success).toBe(true);
    expect(
      CreateMeasureSchema.safeParse({ ...input, aggregation: { default: 'median' } }).success,
    ).toBe(false);
    expect(
      CreateMeasureSchema.safeParse({ ...input, numberFormat: { ...numberFormat, decimals: 7 } })
        .success,
    ).toBe(false);
    expect(
      CreateMeasureSchema.safeParse({ ...input, validation: { min: 5, max: 1 } }).success,
    ).toBe(false);
    expect(UpdateMeasureSchema.safeParse({ validation: null, editableLevels: null }).success).toBe(
      true,
    );
  });

  it('defaults optional worksheet fields to the caller and validates ids', () => {
    const input = {
      name: 'Sheet',
      rowDimensionIds: ['1'],
      measureIds: ['2'],
      horizon: { startPeriodId: '3', endPeriodId: '4' },
      defaultView: { rowDepths: { '1': 1 }, timeDepth: 2 },
    };
    expect(CreateWorksheetSchema.safeParse(input).success).toBe(true);
    expect(CreateWorksheetSchema.safeParse({ ...input, rowDimensionIds: [] }).success).toBe(false);
    expect(CreateWorksheetSchema.safeParse({ ...input, measureIds: ['x'] }).success).toBe(false);
  });

  it('takes attribute measures without editable levels (D28)', () => {
    const input = {
      code: 'UNITS',
      name: 'Units',
      cubeId: '1',
      aggregation: { default: 'sum' },
      numberFormat,
    };
    expect(CreateAttributeMeasureSchema.safeParse(input).success).toBe(true);
    expect(
      CreateAttributeMeasureSchema.safeParse({ ...input, editableLevels: { '1': ['2'] } }).success,
    ).toBe(false);
    expect(UpdateAttributeMeasureSchema.safeParse({ validation: null }).success).toBe(true);
    expect(UpdateAttributeMeasureSchema.safeParse({ editableLevels: null }).success).toBe(false);
    expect(UpdateAttributeMeasureSchema.safeParse({}).success).toBe(false);
  });

  it('takes 1 to 10 row attributes and one row depth on an attribute worksheet', () => {
    const input = {
      name: 'Sheet',
      rows: [{ dimensionId: '1', attributeId: '5' }],
      measureIds: ['2'],
      horizon: { startPeriodId: '3', endPeriodId: '4' },
      defaultView: { rowDepth: 1, timeDepth: 2 },
    };
    expect(CreateAttributeWorksheetSchema.safeParse(input).success).toBe(true);
    expect(CreateAttributeWorksheetSchema.safeParse({ ...input, rows: [] }).success).toBe(false);
    const eleven = Array.from({ length: 11 }, (_, at) => ({
      dimensionId: '1',
      attributeId: String(at + 1),
    }));
    expect(CreateAttributeWorksheetSchema.safeParse({ ...input, rows: eleven }).success).toBe(
      false,
    );
    expect(
      CreateAttributeWorksheetSchema.safeParse({
        ...input,
        defaultView: { rowDepths: { '1': 1 }, timeDepth: 2 },
      }).success,
    ).toBe(false);
    expect(
      CreateAttributeWorksheetSchema.safeParse({ ...input, rowDimensionIds: ['1'] }).success,
    ).toBe(false);
    expect(UpdateAttributeWorksheetSchema.safeParse({ name: 'Renamed' }).success).toBe(true);
    expect(UpdateAttributeWorksheetSchema.safeParse({}).success).toBe(false);
  });

  it('allows only isDefault true on a scenario and requires code and name to copy', () => {
    expect(UpdateScenarioSchema.safeParse({ isDefault: true }).success).toBe(true);
    expect(UpdateScenarioSchema.safeParse({ isDefault: false }).success).toBe(false);
    expect(UpdateScenarioSchema.safeParse({ status: 'deleted' }).success).toBe(false);
    expect(CopyScenarioSchema.safeParse({ code: 'C' }).success).toBe(false);
  });
});
