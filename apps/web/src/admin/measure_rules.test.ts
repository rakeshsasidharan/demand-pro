import { createAggregatorRegistry, defineAggregator } from '@demandpro/aggregation';
import type { AttributeMeasure, ReadCube } from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import {
  checkDraft,
  describeEvaluation,
  draftFromMeasure,
  draftToPayload,
  emptyDraft,
  type MeasureContext,
  type MeasureDimension,
  type MeasureDraft,
} from './measure_rules';

const dim = (
  id: string,
  name: string,
  kind: 'standard' | 'time' = 'standard',
): MeasureDimension => ({ id, name, kind });
const DIMENSIONS = [dim('1', 'Product'), dim('2', 'Location'), dim('9', 'Time', 'time')];
const CUBE: ReadCube = { id: '5', code: 'SALES', name: 'Sales', dimensionIds: ['1', '2'] };
const NUMBER_FORMAT = {
  decimals: 0,
  thousandsSeparator: true,
  negativeStyle: 'minus' as const,
  nullDisplay: '—',
};
const MEASURE: AttributeMeasure = {
  id: '70',
  code: 'UNITS',
  name: 'Units',
  cubeId: '5',
  displayOrder: 1,
  aggregation: { default: 'sum' },
  editable: true,
  spreadFallback: 'equal',
  numberFormat: NUMBER_FORMAT,
};
const BASELINE: AttributeMeasure = {
  ...MEASURE,
  id: '71',
  code: 'STAT',
  name: 'Statistical forecast',
  editable: false,
};
const context = (extra: Partial<MeasureContext> = {}): MeasureContext => ({
  cubes: [CUBE],
  dimensions: DIMENSIONS,
  measures: [MEASURE],
  ...extra,
});
const median = () =>
  defineAggregator<number[]>({
    id: 'median',
    ordered: false,
    homogeneous: false,
    init: () => [],
    add: (state, value) => (value === null ? state : [...state, value]),
    merge: (a, b) => [...a, ...b],
    finalize: (state) => state[0] ?? null,
  });
const draft = (patch: Partial<MeasureDraft> = {}): MeasureDraft => ({
  ...emptyDraft('5'),
  code: 'REV',
  name: 'Revenue',
  ...patch,
});

describe('checkDraft', () => {
  it('accepts a simple sum measure and builds the payload', () => {
    const result = checkDraft(draft(), context());
    expect(result.problems).toEqual([]);
    expect(result.payload).toMatchObject({
      code: 'REV',
      name: 'Revenue',
      cubeId: '5',
      aggregation: { default: 'sum' },
      editable: true,
      spreadFallback: 'equal',
    });
  });

  it('builds the override of a measure with a baseline and a reason threshold', () => {
    const result = checkDraft(
      draft({ baselineMeasureId: '71', reasonThreshold: '12.5' }),
      context({ measures: [MEASURE, BASELINE] }),
    );
    expect(result.problems).toEqual([]);
    expect(result.payload?.override).toEqual({
      baselineMeasureId: '71',
      reasonRequiredAbovePct: 12.5,
    });
  });

  it('leaves the threshold out when it is empty, and the override out without a baseline', () => {
    expect(
      checkDraft(draft({ baselineMeasureId: '71' }), context({ measures: [MEASURE, BASELINE] }))
        .payload?.override,
    ).toEqual({
      baselineMeasureId: '71',
    });
    expect(
      checkDraft(draft({ reasonThreshold: '10' }), context({ measures: [MEASURE, BASELINE] }))
        .payload?.override,
    ).toBeUndefined();
  });

  it('refuses a threshold that is not above zero', () => {
    const result = checkDraft(
      draft({ baselineMeasureId: '71', reasonThreshold: '0' }),
      context({ measures: [MEASURE, BASELINE] }),
    );
    expect(result.payload).toBeUndefined();
    expect(result.problems.join(' ')).toMatch(/greater than 0/);
  });

  it('reads the override of a measure back into its draft', () => {
    expect(
      draftFromMeasure({
        ...MEASURE,
        override: { baselineMeasureId: '71', reasonRequiredAbovePct: 10 },
      }),
    ).toMatchObject({ baselineMeasureId: '71', reasonThreshold: '10' });
    expect(draftFromMeasure(MEASURE)).toMatchObject({ baselineMeasureId: '', reasonThreshold: '' });
  });

  it('requires a cube and configured time', () => {
    expect(checkDraft(draft({ cubeId: '' }), context()).problems).toEqual(['Choose a cube.']);
    expect(
      checkDraft(draft(), context({ dimensions: DIMENSIONS.slice(0, 2) })).problems[0],
    ).toMatch(/Time has not been configured/);
  });

  it('explains a missing weight and offers no weight when the cube has no other measure', () => {
    const none = checkDraft(draft({ defaultRule: 'weightedAverage' }), context({ measures: [] }));
    expect(none.payload).toBeUndefined();
    expect(none.problems.join(' ')).toMatch(/has none yet/);
    const some = checkDraft(draft({ defaultRule: 'weightedAverage' }), context());
    expect(some.problems.join(' ')).toMatch(/Choose the weight measure/);
  });

  it('accepts a weighted average with a weight from the same cube', () => {
    const result = checkDraft(
      draft({ defaultRule: 'weightedAverage', weightMeasureId: '70' }),
      context(),
    );
    expect(result.problems).toEqual([]);
    expect(result.payload?.aggregation.weightMeasureId).toBe('70');
  });

  it('rejects a weight measure that would loop back to the measure being edited', () => {
    const weighted: AttributeMeasure = {
      ...MEASURE,
      id: '71',
      code: 'PRICE',
      name: 'Price',
      aggregation: { default: 'weightedAverage', weightMeasureId: '70' },
    };
    const result = checkDraft(
      draft({ defaultRule: 'weightedAverage', weightMeasureId: '71' }),
      context({ measures: [MEASURE, weighted], editingId: '70' }),
    );
    expect(result.problems.join(' ')).toMatch(/form a cycle/);
  });

  it('rejects the custom rule when nothing is registered, and an unknown key', () => {
    const none = checkDraft(draft({ defaultRule: 'custom' }), context());
    expect(none.problems.join(' ')).toMatch(/No custom aggregators are registered/);
    const registry = createAggregatorRegistry().register('median', median());
    const missing = checkDraft(draft({ defaultRule: 'custom' }), context({ registry }));
    expect(missing.problems.join(' ')).toMatch(/Choose the custom aggregator/);
  });

  it('refuses a non-homogeneous custom aggregator on an editable measure, with the reason', () => {
    const registry = createAggregatorRegistry().register('median', median());
    const editable = checkDraft(
      draft({ defaultRule: 'custom', customAggregator: 'median', editable: true }),
      context({ registry }),
    );
    expect(editable.problems.join(' ')).toMatch(/not homogeneous/);
    const readOnly = checkDraft(
      draft({ defaultRule: 'custom', customAggregator: 'median', editable: false }),
      context({ registry }),
    );
    expect(readOnly.problems).toEqual([]);
  });

  it('validates overrides and the evaluation order', () => {
    const duplicate = checkDraft(
      draft({
        overrides: [
          { dimensionId: '1', rule: 'average' },
          { dimensionId: '1', rule: 'max' },
        ],
      }),
      context(),
    );
    expect(duplicate.problems.join(' ')).toMatch(/only one override/);
    const foreign = checkDraft(
      draft({ overrides: [{ dimensionId: '77', rule: 'max' }] }),
      context(),
    );
    expect(foreign.problems.join(' ')).toMatch(/not in this cube/);
    const incomplete = checkDraft(draft({ order: ['1', '9'] }), context());
    expect(incomplete.problems.join(' ')).toMatch(/must list every dimension/);
    const complete = checkDraft(
      draft({ overrides: [{ dimensionId: '9', rule: 'last' }], order: ['9', '2', '1'] }),
      context(),
    );
    expect(complete.problems).toEqual([]);
    expect(complete.payload?.aggregation.order).toEqual(['9', '2', '1']);
  });

  it('rejects a duplicate code, a bad range and a bad format', () => {
    expect(checkDraft(draft({ code: 'UNITS' }), context()).problems.join(' ')).toMatch(
      /already used by Units/,
    );
    expect(checkDraft(draft({ code: 'UNITS' }), context({ editingId: '70' })).problems).toEqual([]);
    expect(checkDraft(draft({ min: '10', max: '5' }), context()).problems.join(' ')).toMatch(
      /min must not be greater/,
    );
    expect(checkDraft(draft({ decimals: '9' }), context()).problems.length).toBeGreaterThan(0);
    expect(checkDraft(draft({ name: ' ' }), context()).problems.length).toBeGreaterThan(0);
  });
});

describe('draftToPayload', () => {
  it('drops empty optional fields and unused weight or custom settings', () => {
    const payload = draftToPayload(draft({ weightMeasureId: '70', customAggregator: 'x' })) as {
      aggregation: Record<string, unknown>;
      validation: unknown;
      numberFormat: Record<string, unknown>;
    };
    expect(payload.aggregation).toEqual({ default: 'sum' });
    expect(payload.validation).toEqual({});
    expect(payload.numberFormat).not.toHaveProperty('prefix');
  });

  it('round-trips an existing measure', () => {
    const full: AttributeMeasure = {
      ...MEASURE,
      aggregation: {
        default: 'sum',
        overrides: [{ dimensionId: '9', rule: 'last' }],
        order: ['9', '1', '2'],
      },
      validation: { min: 0, max: 10, integer: true },
      numberFormat: { ...NUMBER_FORMAT, prefix: '$', decimals: 2 },
    };
    const result = checkDraft(draftFromMeasure(full), context({ editingId: '70' }));
    expect(result.problems).toEqual([]);
    expect(result.payload).toMatchObject({
      aggregation: full.aggregation,
      validation: full.validation,
      numberFormat: full.numberFormat,
    });
  });
});

describe('the attribute model (D27, D28)', () => {
  it('sends no editable levels', () => {
    expect(draftToPayload(draft())).not.toHaveProperty('editableLevels');
    expect(checkDraft(draft(), context()).payload).not.toHaveProperty('editableLevels');
  });

  it('still reports the other problems', () => {
    expect(checkDraft(draft({ name: ' ' }), context()).problems.length).toBeGreaterThan(0);
  });
});

describe('describeEvaluation', () => {
  it('says the order does not matter when one unordered rule applies everywhere', () => {
    expect(describeEvaluation(draft(), CUBE, DIMENSIONS)).toEqual([
      'Every dimension uses sum, so the order does not matter.',
    ]);
  });

  it('lists the reduction steps in order, honouring a custom order', () => {
    const lines = describeEvaluation(
      draft({ overrides: [{ dimensionId: '9', rule: 'last' }] }),
      CUBE,
      DIMENSIONS,
    );
    expect(lines).toEqual(['1. Product: sum', '2. Location: sum', '3. Time: last']);
    expect(
      describeEvaluation(
        draft({ overrides: [{ dimensionId: '9', rule: 'last' }], order: ['9', '1', '2'] }),
        CUBE,
        DIMENSIONS,
      )[0],
    ).toBe('1. Time: last');
  });

  it('says nothing for an invalid configuration', () => {
    expect(describeEvaluation(draft({ defaultRule: 'custom' }), CUBE, DIMENSIONS)).toEqual([]);
  });
});
