import { describe, expect, it } from 'vitest';
import {
  CellHistoryQuerySchema,
  CreateMeasureSchema,
  CreateOverrideReasonSchema,
  MeasureDefinitionSchema,
  UpdateMeasureSchema,
  UpdateOverrideReasonSchema,
  validateMeasureAgainstCube,
} from './index';
import { consensusMeasure, demandCube } from './fixtures';

const baseline = {
  ...consensusMeasure,
  id: 'm-stat',
  code: 'STAT',
  name: 'Statistical forecast',
  editable: false,
};
const override = {
  ...consensusMeasure,
  id: 'm-cons',
  code: 'CONS',
  name: 'Consensus',
  editable: true,
  override: { baselineMeasureId: 'm-stat', reasonRequiredAbovePct: 10 },
};
const context = (cubeMeasures: Array<typeof baseline | typeof override>) => ({
  cube: demandCube,
  timeDimensionId: 'dim-time',
  cubeMeasureIds: ['m-stat', 'm-cons', ...cubeMeasures.map((m) => m.id)],
  cubeMeasures,
});

describe('override measures (D21, D22)', () => {
  it('accepts an override with and without a reason threshold', () => {
    expect(MeasureDefinitionSchema.safeParse(override).success).toBe(true);
    expect(
      MeasureDefinitionSchema.safeParse({
        ...override,
        override: { baselineMeasureId: 'm-stat' },
      }).success,
    ).toBe(true);
  });

  it('rejects a non-positive or non-finite threshold and unknown keys', () => {
    for (const reasonRequiredAbovePct of [0, -5, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(
        MeasureDefinitionSchema.safeParse({
          ...override,
          override: { baselineMeasureId: 'm-stat', reasonRequiredAbovePct },
        }).success,
      ).toBe(false);
    }
    expect(
      MeasureDefinitionSchema.safeParse({
        ...override,
        override: { baselineMeasureId: 'm-stat', extra: 1 },
      }).success,
    ).toBe(false);
  });

  it('requires an override measure to be editable and not to override itself', () => {
    const notEditable = MeasureDefinitionSchema.safeParse({ ...override, editable: false });
    expect(notEditable.success).toBe(false);
    expect(notEditable.error?.issues[0]?.message).toMatch(/must be editable/);
    const self = MeasureDefinitionSchema.safeParse({
      ...override,
      override: { baselineMeasureId: 'm-cons' },
    });
    expect(self.success).toBe(false);
    expect(self.error?.issues[0]?.message).toMatch(/cannot override itself/);
  });

  it('checks the baseline against its cube', () => {
    expect(validateMeasureAgainstCube(override, context([baseline]))).toEqual([]);

    const editable = validateMeasureAgainstCube(
      override,
      context([{ ...baseline, editable: true }]),
    );
    expect(editable.map((i) => i.message)).toEqual([expect.stringMatching(/must be read-only/)]);

    const chained = validateMeasureAgainstCube(
      override,
      context([{ ...baseline, override: { baselineMeasureId: 'm-x' } } as never]),
    );
    expect(chained.map((i) => i.message)).toEqual([expect.stringMatching(/itself an override/)]);

    const other = validateMeasureAgainstCube(
      override,
      context([{ ...baseline, aggregation: { default: 'average' } }]),
    );
    expect(other.map((i) => i.message)).toEqual([expect.stringMatching(/same aggregation rules/)]);

    const missing = validateMeasureAgainstCube(
      { ...override, override: { baselineMeasureId: 'm-nope' } },
      context([baseline]),
    );
    expect(missing.map((i) => i.message)).toEqual([expect.stringMatching(/is not in cube/)]);
  });

  it('compares aggregation rules regardless of the order of per-dimension rules', () => {
    const rules = [
      { dimensionId: 'dim-time', rule: 'last' as const },
      { dimensionId: 'dim-product', rule: 'max' as const },
    ];
    const issues = validateMeasureAgainstCube(
      { ...override, aggregation: { default: 'sum', overrides: rules } },
      context([{ ...baseline, aggregation: { default: 'sum', overrides: [...rules].reverse() } }]),
    );
    expect(issues).toEqual([]);
  });

  it('does not let an override measure be the baseline of another', () => {
    const second = {
      ...override,
      id: 'm-second',
      code: 'SECOND',
      override: { baselineMeasureId: 'm-cons' },
    };
    const issues = validateMeasureAgainstCube(override, context([baseline, second]));
    expect(issues.map((i) => i.message)).toEqual([expect.stringMatching(/overrides this measure/)]);
  });

  it('is part of the create and update measure contracts', () => {
    const create = {
      code: 'CONS',
      name: 'Consensus',
      cubeId: '1',
      aggregation: { default: 'sum' },
      editable: true,
      override: { baselineMeasureId: '2', reasonRequiredAbovePct: 15 },
      numberFormat: { decimals: 0, thousandsSeparator: true, negativeStyle: 'minus' },
    };
    expect(CreateMeasureSchema.safeParse(create).success).toBe(true);
    expect(UpdateMeasureSchema.safeParse({ override: null }).success).toBe(true);
    expect(UpdateMeasureSchema.safeParse({ override: { baselineMeasureId: '2' } }).success).toBe(
      true,
    );
  });
});

describe('override reason contracts (D22)', () => {
  it('creates a reason from a code and a name, trimming both', () => {
    expect(CreateOverrideReasonSchema.parse({ code: ' PROMO ', name: ' Promotion ' })).toEqual({
      code: 'PROMO',
      name: 'Promotion',
    });
    for (const bad of [
      { code: '', name: 'x' },
      { code: 'has space', name: 'x' },
      { code: 'a'.repeat(65), name: 'x' },
      { code: 'ok', name: '' },
    ]) {
      expect(CreateOverrideReasonSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('never changes a code and needs at least one field to update', () => {
    expect(UpdateOverrideReasonSchema.safeParse({}).success).toBe(false);
    expect(UpdateOverrideReasonSchema.safeParse({ code: 'NEW' }).success).toBe(false);
    expect(UpdateOverrideReasonSchema.safeParse({ active: false }).success).toBe(true);
  });

  it('parses the history query string, defaulting and capping the limit', () => {
    const parsed = CellHistoryQuerySchema.parse({
      scenarioId: '1',
      measureId: '2',
      periodId: '3',
      members: '{"7":"8"}',
    });
    expect(parsed).toMatchObject({ members: { '7': '8' }, limit: 100 });
    expect(
      CellHistoryQuerySchema.parse({ scenarioId: '1', measureId: '2', periodId: '3', limit: '5' })
        .limit,
    ).toBe(5);
    for (const bad of [{ limit: '0' }, { limit: '101' }, { members: 'nope' }, { members: '[]' }]) {
      expect(
        CellHistoryQuerySchema.safeParse({ scenarioId: '1', measureId: '2', periodId: '3', ...bad })
          .success,
      ).toBe(false);
    }
  });
});
