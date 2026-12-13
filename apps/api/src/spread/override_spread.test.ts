import type { CompactMembers } from '@demandpro/domain';
import { buildDimensionIndex } from '@demandpro/hierarchy';
import { describe, expect, it } from 'vitest';
import { ScenarioCube, buildCubeStructure } from '../cube';
import { sumRule } from '../cube/test_support';
import {
  clearOverrides,
  spreadEdit,
  type SpreadApplied,
  type SpreadMeasure,
} from './spread_engine';

/** Product ALL > Laptops > A, B; Site ALL > X, Y; Time ALL > Q1 > W1..W4. Rows: A×X, A×Y, B×X. */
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
const LAPTOPS_X = [1, 1];
const Q1 = 1;
const A_X = 0;
const B_X = 2;

const BASELINE_ROWS = [
  [60, 10, 20, 30], // A×X
  [7, 7, 7, 7], // A×Y
  [40, 5, 15, 25], // B×X
];

const OVERRIDE: SpreadMeasure = {
  id: 'ovr',
  aggregation: sumRule(),
  editable: true,
  spreadFallback: 'equal',
  numberFormat: { decimals: 0 },
};

function build(): ScenarioCube {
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
      { id: 'AY', positions: [leaf(2, PRODUCT), leaf(2, SITE)] },
      { id: 'BX', positions: [leaf(3, PRODUCT), leaf(1, SITE)] },
    ],
  });
  return new ScenarioCube(
    structure,
    [
      { id: 'base', aggregation: sumRule() },
      { id: 'ovr', aggregation: sumRule(), overrideOf: 'base' },
    ],
    new Map([
      ['base', Float64Array.from(BASELINE_ROWS.flat())],
      ['ovr', new Float64Array(12).fill(Number.NaN)],
    ]),
  );
}

function applied(cube: ScenarioCube, result: ReturnType<typeof spreadEdit>): SpreadApplied {
  expect(result.ok).toBe(true);
  const value = result as SpreadApplied;
  cube.applyEdits(value.edits);
  return value;
}

function spread(cube: ScenarioCube, target: number | null, tuple = LAPTOPS_X, period = Q1) {
  return spreadEdit(cube, { measure: OVERRIDE, tuple, period, target });
}

describe('spreading an override measure (D21)', () => {
  it('uses the baseline as the basis and writes an override to every leaf it changes', () => {
    const cube = build();
    expect(cube.cell('ovr', LAPTOPS_X, Q1)).toBe(205);
    const result = applied(cube, spread(cube, 410));
    expect(result.method).toBe('proportional');
    expect(result.factor).toBe(2);
    expect(result.resultingValue).toBe(410);
    expect(result.changedCells).toBe(8);
    expect(cube.baseValue('ovr', A_X, 0)).toBe(120);
    expect(cube.baseValue('ovr', B_X, 3)).toBe(50);
    // The baseline itself is untouched and the untouched row still shows it.
    expect(cube.baseValue('base', A_X, 0)).toBe(60);
    expect(cube.cell('base', LAPTOPS_X, Q1)).toBe(205);
    expect(cube.baseValue('ovr', 1, 0)).toBeNull();
    expect(cube.effectiveValue('ovr', 1, 0)).toBe(7);
  });

  it('spreads over effective values when only some leaves are overridden', () => {
    const cube = build();
    applied(cube, spread(cube, 100, [2, 1], 2)); // A × X, W1: 60 → 100
    expect(cube.cell('ovr', LAPTOPS_X, Q1)).toBe(245);
    const result = applied(cube, spread(cube, 490));
    expect(result.factor).toBe(2);
    expect(cube.baseValue('ovr', A_X, 0)).toBe(200); // effective 100, doubled
    expect(cube.baseValue('ovr', B_X, 0)).toBe(80); // baseline 40, doubled
    expect(cube.cell('ovr', LAPTOPS_X, Q1)).toBe(490);
    for (const row of [A_X, B_X]) {
      for (let week = 0; week < 4; week += 1) {
        expect(cube.baseValue('ovr', row, week)).not.toBeNull();
      }
    }
  });

  it('records a single-leaf entry as an override even when it equals the baseline', () => {
    const cube = build();
    const result = applied(cube, spread(cube, 60, [2, 1], 2));
    expect(result.changedCells).toBe(1);
    expect(cube.baseValue('ovr', A_X, 0)).toBe(60);
    expect(cube.overrideFlags('ovr', [2, 1], 2)).toBe(3);
  });

  it('treats a blank entry on a single leaf as clearing its override', () => {
    const cube = build();
    applied(cube, spread(cube, 99, [2, 1], 2));
    expect(cube.effectiveValue('ovr', A_X, 0)).toBe(99);
    const result = applied(cube, spread(cube, null, [2, 1], 2));
    expect(result.resultingValue).toBe(60);
    expect(cube.baseValue('ovr', A_X, 0)).toBeNull();
    expect(cube.effectiveValue('ovr', A_X, 0)).toBe(60);
  });

  it('leaves the cube unchanged after a dry run of a non-sum rule', () => {
    const cube = build();
    const before = cube.cell('ovr', LAPTOPS_X, Q1);
    spreadEdit(cube, {
      measure: OVERRIDE,
      tuple: LAPTOPS_X,
      period: Q1,
      target: 300,
      dryRun: true,
    });
    expect(cube.cell('ovr', LAPTOPS_X, Q1)).toBe(before);
    expect(cube.baseValue('ovr', A_X, 0)).toBeNull();
  });
});

describe('clearing overrides (D21)', () => {
  const clear = (
    cube: ScenarioCube,
    extra: Partial<Parameters<typeof clearOverrides>[1]> = {},
    measure: SpreadMeasure = OVERRIDE,
  ) => clearOverrides(cube, { measure, tuple: LAPTOPS_X, period: Q1, ...extra });

  it('removes the overrides of every leaf in scope so the baseline shows again', () => {
    const cube = build();
    applied(cube, spread(cube, 410));
    const result = applied(cube, clear(cube, { expectedValue: 410 }));
    expect(result.method).toBe('clear');
    expect(result.leafCount).toBe(8);
    expect(result.changedCells).toBe(8);
    expect(result.resultingValue).toBe(205);
    expect(cube.cell('ovr', LAPTOPS_X, Q1)).toBe(205);
    expect(cube.overrideFlags('ovr', LAPTOPS_X, Q1)).toBe(0);
  });

  it('keeps the overrides of closed weeks', () => {
    const cube = build();
    applied(cube, spread(cube, 410));
    const result = applied(cube, clear(cube, { lockedWeekCount: 1 }));
    expect(result.changedCells).toBe(6);
    expect(cube.baseValue('ovr', A_X, 0)).toBe(120);
    expect(cube.baseValue('ovr', A_X, 1)).toBeNull();
    expect(cube.overrideFlags('ovr', LAPTOPS_X, Q1)).toBe(1);
  });

  it('succeeds without changes when nothing is overridden', () => {
    const cube = build();
    const result = applied(cube, clear(cube));
    expect(result.changedCells).toBe(0);
    expect(result.resultingValue).toBe(205);
  });

  it('does not leave the cube changed itself', () => {
    const cube = build();
    applied(cube, spread(cube, 410));
    clear(cube);
    expect(cube.baseValue('ovr', A_X, 0)).toBe(120);
    expect(cube.cell('ovr', LAPTOPS_X, Q1)).toBe(410);
  });

  it('reports a conflict when the value changed since it was read', () => {
    const cube = build();
    applied(cube, spread(cube, 410));
    const result = clear(cube, { expectedValue: 205 });
    expect(result).toMatchObject({ ok: false, reason: 'conflict', currentValue: 410 });
  });

  it('rejects measures that are not editable overrides', () => {
    const cube = build();
    expect(clear(cube, {}, { ...OVERRIDE, id: 'base' })).toMatchObject({
      ok: false,
      reason: 'not_editable',
    });
    expect(clear(cube, {}, { ...OVERRIDE, editable: false })).toMatchObject({
      ok: false,
      reason: 'not_editable',
    });
  });

  it('rejects a level the measure cannot be edited at', () => {
    const cube = build();
    const result = clear(cube, { allowedLevels: { product: new Set([2]) } });
    expect(result).toMatchObject({ ok: false, reason: 'not_editable' });
  });
});
