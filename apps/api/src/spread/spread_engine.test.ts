import { createAggregatorRegistry, defineAggregator, sum } from '@demandpro/aggregation';
import type { Aggregation, CompactMembers } from '@demandpro/domain';
import { buildDimensionIndex } from '@demandpro/hierarchy';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ScenarioCube, buildCubeStructure, type CubeMeasure } from '../cube';
import { prng, randomCube, randomTuple, sumRule } from '../cube/test_support';
import { largestRemainderRound, roundToPrecision } from './rounding';
import {
  describeEditability,
  spreadEdit,
  type SpreadApplied,
  type SpreadMeasure,
  type SpreadResult,
} from './spread_engine';

/**
 * Product: ALL(0) > Laptops(1) > A(2), B(3). Site: ALL(0) > X(1), Y(2).
 * Time: ALL(0) > Q1(1) > W1..W4 (2..5). Rows: A×X, A×Y, B×X (sorted by position).
 */
function members(parent: number[], level: number[], names: string[]): CompactMembers {
  const hasChild = new Set(parent);
  return {
    ids: names,
    codes: names,
    names,
    parentIndex: parent,
    levelIndex: level,
    sortOrder: parent.map((_, index) => index),
    isLeaf: parent.map((_, index) => !hasChild.has(index)),
  };
}

const PRODUCT = buildDimensionIndex(
  members([-1, 0, 1, 1], [0, 1, 2, 2], ['ALL', 'Laptops', 'A', 'B']),
);
const SITE = buildDimensionIndex(members([-1, 0, 0], [0, 1, 1], ['ALL', 'X', 'Y']));
const TIME = buildDimensionIndex(
  members([-1, 0, 1, 1, 1, 1], [0, 1, 2, 2, 2, 2], ['ALL', 'Q1', 'W1', 'W2', 'W3', 'W4']),
);
const AX = 0;
const AY = 1;
const BX = 2;
const LAPTOPS_X = [1, 1];
const Q1 = 1;

const NaN_ = Number.NaN;
const DEFAULT_MEASURE: SpreadMeasure = {
  id: 'm',
  aggregation: sumRule(),
  editable: true,
  spreadFallback: 'equal',
  numberFormat: { decimals: 0 },
};

interface Options {
  readonly aggregation?: Aggregation;
  readonly values?: number[];
  readonly registry?: ReturnType<typeof createAggregatorRegistry>;
}

/** Values are row-major, four weeks per row, listed in the order A×X, B×X, A×Y. */
function build(options: Options = {}): ScenarioCube {
  const leaf = (member: number, dimension: typeof PRODUCT): number =>
    dimension.leafLo[member] as number;
  const structure = buildCubeStructure({
    cubeId: 'c',
    dimensionIds: ['product', 'site'],
    timeDimensionId: 'time',
    dimensions: [PRODUCT, SITE],
    time: TIME,
    intersections: [
      { id: 'AX', positions: [leaf(2, PRODUCT), leaf(1, SITE)] },
      { id: 'BX', positions: [leaf(3, PRODUCT), leaf(1, SITE)] },
      { id: 'AY', positions: [leaf(2, PRODUCT), leaf(2, SITE)] },
    ],
  });
  const measures: CubeMeasure[] = [{ id: 'm', aggregation: options.aggregation ?? sumRule() }];
  const values = options.values ?? [
    ...[60, 10, 20, 30], // A×X
    ...[40, 5, 15, 25], // B×X
    ...[7, 7, 7, 7], // A×Y
  ];
  // The cube sorts rows by position: A×X, A×Y, B×X. Callers list values as A×X, B×X, A×Y.
  const sorted = [...values.slice(0, 4), ...values.slice(8, 12), ...values.slice(4, 8)];
  return new ScenarioCube(
    structure,
    measures,
    new Map([['m', Float64Array.from(sorted)]]),
    options.registry === undefined ? {} : { registry: options.registry },
  );
}

function apply(cube: ScenarioCube, result: SpreadResult): SpreadApplied {
  expect(result.ok).toBe(true);
  const applied = result as SpreadApplied;
  cube.applyEdits(applied.edits);
  return applied;
}

function edit(
  cube: ScenarioCube,
  target: number | null,
  extra: Partial<Parameters<typeof spreadEdit>[1]> = {},
  measure: SpreadMeasure = DEFAULT_MEASURE,
  tuple: readonly number[] = LAPTOPS_X,
  period = Q1,
): SpreadResult {
  return spreadEdit(cube, { measure, tuple, period, target, ...extra });
}

function rejected(result: SpreadResult): { reason: string; message: string } {
  expect(result.ok).toBe(false);
  return result as { reason: string; message: string };
}

describe('worked example (tech spec §7.3)', () => {
  it('scales every leaf by k and the aggregate becomes the target', () => {
    const cube = build();
    expect(cube.cell('m', LAPTOPS_X, Q1)).toBe(205);
    const result = apply(
      cube,
      edit(cube, 307.5, {}, { ...DEFAULT_MEASURE, numberFormat: { decimals: 2 } }),
    );
    expect(result.method).toBe('proportional');
    expect(result.factor).toBe(1.5);
    expect(result.leafCount).toBe(8);
    expect(result.changedCells).toBe(8);
    expect(cube.baseValue('m', 0, 0)).toBe(90); // Product A × W1: 60 × 1.5
    expect(cube.baseValue('m', BX, 0)).toBe(60); // Product B × W1: 40 × 1.5
    expect(cube.cell('m', LAPTOPS_X, Q1)).toBe(307.5);
    expect(cube.baseValue('m', AY, 0)).toBe(7); // A×Y is outside the scope
  });

  it('adjusts the largest remainders so the rounded leaves add up exactly', () => {
    const cube = build();
    const result = apply(cube, edit(cube, 308));
    expect(result.resultingValue).toBe(308);
    expect(result.roundingDelta).toBe(0);
    expect(cube.cell('m', LAPTOPS_X, Q1)).toBe(308);
    for (const row of [AX, BX]) {
      for (let week = 0; week < 4; week += 1) {
        expect(Number.isInteger(cube.baseValue('m', row, week))).toBe(true);
      }
    }
  });

  it('leaves the cube unchanged: it only returns the edits', () => {
    const cube = build();
    edit(cube, 400);
    expect(cube.cell('m', LAPTOPS_X, Q1)).toBe(205);
  });
});

describe('rounding', () => {
  it('rounds half away from zero at the stored precision', () => {
    expect(roundToPrecision(2.5, 0)).toBe(3);
    expect(roundToPrecision(-2.5, 0)).toBe(-3);
    expect(roundToPrecision(1.005, 2)).toBe(1.01);
    expect(roundToPrecision(0.1 + 0.2, 6)).toBe(0.3);
  });

  it('distributes the missing units to the largest remainders, lowest index first on ties', () => {
    const rounded = largestRemainderRound(Float64Array.from([1.5, 1.5, 1.5, 1.5]), 6, 0);
    expect([...rounded]).toEqual([2, 2, 1, 1]);
    expect([...largestRemainderRound(Float64Array.from([0.9, 0.9, 0.2]), 2, 0)]).toEqual([1, 1, 0]);
    expect([...largestRemainderRound(Float64Array.from([-1.5, -1.5]), -3, 0)]).toEqual([-1, -2]);
    expect([...largestRemainderRound(Float64Array.from([1.2, 2.8]), 4, 0)]).toEqual([1, 3]);
    expect([...largestRemainderRound(new Float64Array(0), 0, 0)]).toEqual([]);
  });

  it('keeps decimals sums exact in units of the stored precision', () => {
    const rounded = largestRemainderRound(Float64Array.from([1 / 3, 1 / 3, 1 / 3]), 1, 2);
    expect(Math.round(rounded.reduce((a, b) => a + b, 0) * 100)).toBe(100);
  });

  it('uses whole numbers when the measure is integer', () => {
    const cube = build();
    const measure: SpreadMeasure = {
      ...DEFAULT_MEASURE,
      numberFormat: { decimals: 2 },
      validation: { integer: true },
    };
    const result = apply(cube, edit(cube, 300, {}, measure));
    expect(result.resultingValue).toBe(300);
    expect(rejected(edit(cube, 300.5, {}, measure)).reason).toBe('validation');
  });

  it('reports the rounding difference for non-sum measures', () => {
    const cube = build({ aggregation: { default: 'average' } });
    const result = apply(
      cube,
      edit(cube, 10, {}, { ...DEFAULT_MEASURE, aggregation: { default: 'average' } }),
    );
    expect(Math.abs(result.roundingDelta)).toBeLessThanOrEqual(0.5);
    expect(cube.cell('m', LAPTOPS_X, Q1)).toBe(result.resultingValue);
  });
});

describe('single leaf', () => {
  it('sets the cell', () => {
    const cube = build();
    const result = apply(cube, edit(cube, 99, {}, DEFAULT_MEASURE, [2, 1], 2));
    expect(result.method).toBe('set');
    expect(result.leafCount).toBe(1);
    expect(cube.baseValue('m', 0, 0)).toBe(99);
  });

  it('clears the cell with null', () => {
    const cube = build();
    apply(cube, edit(cube, null, {}, DEFAULT_MEASURE, [2, 1], 2));
    expect(cube.baseValue('m', 0, 0)).toBeNull();
  });

  it('rejects null on more than one cell', () => {
    expect(rejected(edit(build(), null)).reason).toBe('validation');
  });

  it('is a no-op when the value is unchanged', () => {
    const cube = build();
    expect(apply(cube, edit(cube, 60, {}, DEFAULT_MEASURE, [2, 1], 2)).changedCells).toBe(0);
  });

  it('rejects a closed week', () => {
    const cube = build();
    const result = edit(cube, 5, { lockedWeekCount: 1 }, DEFAULT_MEASURE, [2, 1], 2);
    expect(rejected(result).reason).toBe('locked_in_scope');
  });

  it('works for a measure that cannot be spread', () => {
    const registry = createAggregatorRegistry().register(
      'opaque',
      defineAggregator({ ...sum, id: 'opaque', homogeneous: false }),
    );
    const aggregation: Aggregation = { default: 'custom', customAggregator: 'opaque' };
    const cube = build({ aggregation, registry });
    const measure = { ...DEFAULT_MEASURE, aggregation };
    expect(
      spreadEdit(cube, { measure, tuple: [2, 1], period: 2, target: 3 }, { registry }).ok,
    ).toBe(true);
  });
});

describe('rejections', () => {
  it('not_editable: a read-only measure', () => {
    const cube = build();
    expect(rejected(edit(cube, 1, {}, { ...DEFAULT_MEASURE, editable: false })).reason).toBe(
      'not_editable',
    );
  });

  it('not_editable: a level the measure may not be edited at', () => {
    const cube = build();
    // Product level 1 (Laptops) is not allowed, only level 2.
    const allowedLevels = { product: new Set([2]) };
    expect(rejected(edit(cube, 1, { allowedLevels })).reason).toBe('not_editable');
    // Time level 1 (the quarter) is not allowed, only weeks (level 2).
    expect(rejected(edit(cube, 1, { allowedLevels: { time: new Set([2]) } })).reason).toBe(
      'not_editable',
    );
    expect(
      edit(cube, 1, { allowedLevels: { product: new Set([1, 2]), time: new Set([1]) } }).ok,
    ).toBe(true);
  });

  it('not_spreadable: a custom aggregator that is not homogeneous', () => {
    const registry = createAggregatorRegistry().register(
      'opaque',
      defineAggregator({ ...sum, id: 'opaque', homogeneous: false }),
    );
    const aggregation: Aggregation = { default: 'custom', customAggregator: 'opaque' };
    const cube = build({ aggregation, registry });
    const result = spreadEdit(
      cube,
      { measure: { ...DEFAULT_MEASURE, aggregation }, tuple: LAPTOPS_X, period: Q1, target: 5 },
      { registry },
    );
    expect(rejected(result).reason).toBe('not_spreadable');
  });

  it('not_spreadable: a sign change on a measure that is not linear', () => {
    const aggregation: Aggregation = { default: 'max' };
    const cube = build({ aggregation });
    const result = edit(cube, -5, {}, { ...DEFAULT_MEASURE, aggregation });
    expect(rejected(result).reason).toBe('not_spreadable');
  });

  it('conflict: returns the current aggregate', () => {
    const cube = build();
    const result = edit(cube, 300, { expectedValue: 204 });
    expect(rejected(result).reason).toBe('conflict');
    expect((result as { currentValue?: number | null }).currentValue).toBe(205);
    expect(edit(cube, 300, { expectedValue: 205 }).ok).toBe(true);
    expect(rejected(edit(cube, 300, { expectedValue: null })).reason).toBe('conflict');
  });

  it('no_basis: the reject fallback on a zero or null aggregate', () => {
    const cube = build({ values: new Array<number>(12).fill(0) });
    const measure: SpreadMeasure = { ...DEFAULT_MEASURE, spreadFallback: 'reject' };
    expect(rejected(edit(cube, 10, {}, measure)).reason).toBe('no_basis');
    const empty = build({ values: new Array<number>(12).fill(NaN_) });
    expect(rejected(edit(empty, 10, {}, measure)).reason).toBe('no_basis');
  });

  it('no_basis: a scope without intersections', () => {
    // Site Y × product B has no intersection.
    expect(rejected(edit(build(), 1, {}, DEFAULT_MEASURE, [3, 2])).reason).toBe('no_basis');
  });

  it('locked_in_scope: closed weeks on a measure that is not a sum', () => {
    const aggregation: Aggregation = { default: 'average' };
    const cube = build({ aggregation });
    const result = edit(cube, 10, { lockedWeekCount: 1 }, { ...DEFAULT_MEASURE, aggregation });
    expect(rejected(result).reason).toBe('locked_in_scope');
  });

  it('locked_in_scope: every week of the scope is closed', () => {
    expect(rejected(edit(build(), 10, { lockedWeekCount: 4 })).reason).toBe('locked_in_scope');
  });

  it('mixed_sign: positive and negative leaves', () => {
    const cube = build({ values: [60, -10, 20, 30, 40, 5, 15, 25, 7, 7, 7, 7] });
    expect(rejected(edit(cube, 100)).reason).toBe('mixed_sign');
  });

  it('mixed_sign: not applied when the aggregate is zero (the fallback applies)', () => {
    const cube = build({ values: [10, -10, 0, 0, 0, 0, 0, 0, 7, 7, 7, 7] });
    expect(apply(cube, edit(cube, 8)).method).toBe('equal');
  });

  it('scope_too_large: above the cap', () => {
    const result = spreadEdit(
      build(),
      { measure: DEFAULT_MEASURE, tuple: LAPTOPS_X, period: Q1, target: 1 },
      { maxLeafCells: 7 },
    );
    expect(rejected(result).reason).toBe('scope_too_large');
    expect((result as { leafCount?: number }).leafCount).toBe(8);
  });

  it('validation: min, max and finiteness of the target', () => {
    const cube = build();
    const measure: SpreadMeasure = { ...DEFAULT_MEASURE, validation: { min: 0, max: 1000 } };
    expect(rejected(edit(cube, -1, {}, measure)).reason).toBe('validation');
    expect(rejected(edit(cube, 1001, {}, measure)).reason).toBe('validation');
    expect(rejected(edit(cube, Number.POSITIVE_INFINITY)).reason).toBe('validation');
  });

  it('validation: a resulting leaf out of range rejects the whole edit', () => {
    // Scope total 205 → -205: every leaf would become negative.
    const cube = build();
    const aggregation: Aggregation = { default: 'average' };
    const measure: SpreadMeasure = { ...DEFAULT_MEASURE, aggregation, validation: { max: 70 } };
    const result = rejected(edit(build({ aggregation }), 40, {}, measure));
    expect(result.reason).toBe('validation');
    expect(result.message).toContain('exceed the maximum of 70');
    const below = rejected(edit(cube, 100, {}, { ...DEFAULT_MEASURE, validation: { min: 10 } }));
    expect(below.message).toContain('fall below the minimum of 10');
  });
});

describe('fallbacks (D1a)', () => {
  it('equal on a sum measure spreads T / n over every cell, nulls included', () => {
    const cube = build({ values: [NaN_, 0, NaN_, 0, 0, 0, 0, 0, 7, 7, 7, 7] });
    const result = apply(cube, edit(cube, 16));
    expect(result.method).toBe('equal');
    expect(result.factor).toBeNull();
    expect(cube.cell('m', LAPTOPS_X, Q1)).toBe(16);
    expect(cube.baseValue('m', 0, 0)).toBe(2);
    expect(cube.baseValue('m', BX, 3)).toBe(2);
  });

  it('equal on other rules sets every leaf to T', () => {
    const aggregation: Aggregation = { default: 'average' };
    const cube = build({ aggregation, values: new Array<number>(12).fill(0) });
    const result = apply(cube, edit(cube, 9, {}, { ...DEFAULT_MEASURE, aggregation }));
    expect(result.method).toBe('equal');
    expect(cube.baseValue('m', BX, 2)).toBe(9);
    expect(cube.cell('m', LAPTOPS_X, Q1)).toBe(9);
  });
});

describe('closed weeks (D1b)', () => {
  it('holds locked leaves and spreads the remainder over the open ones', () => {
    const cube = build();
    // W1 is closed: A×X 60 and B×X 40 stay; open leaves held 105, target 250 → R = 150.
    const result = apply(cube, edit(cube, 250, { lockedWeekCount: 1 }));
    expect(cube.baseValue('m', 0, 0)).toBe(60);
    expect(cube.baseValue('m', BX, 0)).toBe(40);
    expect(cube.cell('m', LAPTOPS_X, Q1)).toBe(250);
    expect(result.leafCount).toBe(8);
    expect(result.changedCells).toBe(6);
  });

  it('applies the fallback with the remainder when the open leaves are zero', () => {
    const cube = build({ values: [60, 0, 0, 0, 40, 0, 0, 0, 7, 7, 7, 7] });
    apply(cube, edit(cube, 106, { lockedWeekCount: 1 }));
    expect(cube.cell('m', LAPTOPS_X, Q1)).toBe(106);
    expect(cube.baseValue('m', 0, 0)).toBe(60);
    expect(cube.baseValue('m', 0, 1)).toBe(1);
  });
});

describe('proportional spread details', () => {
  it('leaves null cells null', () => {
    const cube = build({ values: [60, NaN_, 20, 30, 40, 5, NaN_, 25, 7, 7, 7, 7] });
    apply(cube, edit(cube, 400));
    expect(cube.baseValue('m', 0, 1)).toBeNull();
    expect(cube.baseValue('m', BX, 2)).toBeNull();
    expect(cube.cell('m', LAPTOPS_X, Q1)).toBe(400);
  });

  it('spreads negative scopes', () => {
    const cube = build({ values: [-60, -10, -20, -30, -40, -5, -15, -25, 7, 7, 7, 7] });
    apply(cube, edit(cube, -410));
    expect(cube.cell('m', LAPTOPS_X, Q1)).toBe(-410);
  });

  it('scales every leaf to zero when the target is zero', () => {
    const cube = build();
    apply(cube, edit(cube, 0));
    expect(cube.cell('m', LAPTOPS_X, Q1)).toBe(0);
  });

  it('a dry run reports the leaf count and the result without edits', () => {
    const cube = build();
    const result = edit(cube, 400, { dryRun: true }) as SpreadApplied;
    expect(result.dryRun).toBe(true);
    expect(result.edits).toEqual([]);
    expect(result.leafCount).toBe(8);
    expect(result.changedCells).toBe(8);
    expect(cube.cell('m', LAPTOPS_X, Q1)).toBe(205);
  });

  it('a dry run still rejects invalid edits', () => {
    expect(rejected(edit(build(), 1, { dryRun: true, expectedValue: 1 })).reason).toBe('conflict');
  });

  it('restores a non-sum cube after reading back the aggregate', () => {
    const aggregation: Aggregation = { default: 'average' };
    const cube = build({ aggregation });
    edit(cube, 50, {}, { ...DEFAULT_MEASURE, aggregation });
    expect(cube.baseValue('m', 0, 0)).toBe(60);
  });
});

describe('properties', () => {
  const SEEDS = fc.integer({ min: 1, max: 100_000 });

  function sumOf(cube: ScenarioCube, tuple: readonly number[], period: number): number | null {
    return cube.cell('m', tuple, period);
  }

  it('the aggregate of a sum measure equals the target, and locked leaves never change', () => {
    fc.assert(
      fc.property(
        SEEDS,
        fc.integer({ min: 0, max: 600 }),
        fc.integer({ min: 0, max: 6 }),
        (seed, goal, locked) => {
          const fixture = randomCube({ seed, aggregations: { m: sumRule() } });
          const cube = fixture.cube();
          const random = prng(seed + 1);
          const tuple = randomTuple(random, fixture.dimensions);
          const period = Math.floor(random() * fixture.time.size);
          const result = spreadEdit(cube, {
            measure: DEFAULT_MEASURE,
            tuple,
            period,
            target: goal,
            lockedWeekCount: locked,
          });
          if (!result.ok) {
            return;
          }
          const before = Float64Array.from(fixture.values.get('m') as Float64Array);
          cube.applyEdits(result.edits);
          expect(sumOf(cube, tuple, period)).toBe(goal);
          for (const { week, row } of result.edits) {
            expect(week).toBeGreaterThanOrEqual(locked);
            expect(Number.isInteger(cube.baseValue('m', row, week))).toBe(true);
          }
          // Cells outside the edit list are untouched.
          const touched = new Set(
            result.edits.map((e) => e.row * fixture.structure.weekCount + e.week),
          );
          for (let index = 0; index < before.length; index += 1) {
            if (!touched.has(index)) {
              const now = cube.baseValue(
                'm',
                Math.floor(index / fixture.structure.weekCount),
                index % fixture.structure.weekCount,
              );
              const was = before[index] as number;
              expect(now).toBe(was === was ? was : null);
            }
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  for (const rule of ['average', 'min', 'max'] as const) {
    it(`the aggregate of a ${rule} measure is within half a unit of the target`, () => {
      fc.assert(
        fc.property(SEEDS, fc.integer({ min: 0, max: 500 }), (seed, goal) => {
          const aggregation: Aggregation = { default: rule };
          const fixture = randomCube({ seed, aggregations: { m: aggregation } });
          const cube = fixture.cube();
          const random = prng(seed + 1);
          const tuple = randomTuple(random, fixture.dimensions);
          const period = Math.floor(random() * fixture.time.size);
          const result = spreadEdit(cube, {
            measure: { ...DEFAULT_MEASURE, aggregation },
            tuple,
            period,
            target: goal,
          });
          if (!result.ok) {
            return;
          }
          cube.applyEdits(result.edits);
          const after = cube.cell('m', tuple, period) as number;
          expect(Math.abs(after - goal)).toBeLessThanOrEqual(0.5 + 1e-9);
          expect(result.resultingValue).toBe(after);
        }),
        { numRuns: 100 },
      );
    });
  }
});

describe('describeEditability', () => {
  it('reports a read-only measure', () => {
    const measure = { ...DEFAULT_MEASURE, editable: false };
    expect(describeEditability(build(), { measure, tuple: LAPTOPS_X })).toEqual({
      editable: false,
      reason: 'read_only_measure',
    });
  });

  it('checks the levels of the cube dimensions but not the period level', () => {
    const cube = build();
    expect(
      describeEditability(cube, {
        measure: DEFAULT_MEASURE,
        tuple: LAPTOPS_X,
        allowedLevels: { product: new Set([2]) },
      }),
    ).toEqual({ editable: false, reason: 'level_not_editable' });
    // A time restriction depends on the period, which this check does not know.
    expect(
      describeEditability(cube, {
        measure: DEFAULT_MEASURE,
        tuple: LAPTOPS_X,
        allowedLevels: { time: new Set([2]) },
      }),
    ).toEqual({ editable: true });
  });

  it('allows a non-spreadable measure on a single intersection only', () => {
    const registry = createAggregatorRegistry().register(
      'opaque',
      defineAggregator({ ...sum, id: 'opaque', homogeneous: false }),
    );
    const aggregation: Aggregation = { default: 'custom', customAggregator: 'opaque' };
    const cube = build({ aggregation, registry });
    const measure = { ...DEFAULT_MEASURE, aggregation };
    expect(describeEditability(cube, { measure, tuple: LAPTOPS_X }, { registry })).toEqual({
      editable: false,
      reason: 'not_spreadable',
    });
    expect(describeEditability(cube, { measure, tuple: [AX, 2] }, { registry })).toEqual({
      editable: true,
    });
  });

  it('agrees with spreadEdit on eligibility', () => {
    const cube = build();
    expect(describeEditability(cube, { measure: DEFAULT_MEASURE, tuple: LAPTOPS_X })).toEqual({
      editable: true,
    });
    expect(edit(cube, 1).ok).toBe(true);
  });
});
