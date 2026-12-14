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
  type SpreadResult,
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
const A_Y = 1;
const B_X = 2;

const ROWS = [
  [60, 10, 20, 30], // A×X
  [7, 7, 7, 7], // A×Y
  [40, 5, 15, 25], // B×X
];

const QTY: SpreadMeasure = {
  id: 'qty',
  aggregation: sumRule(),
  editable: true,
  spreadFallback: 'equal',
  numberFormat: { decimals: 0 },
};
const PRICE: SpreadMeasure = { ...QTY, id: 'price', aggregation: { default: 'average' } };
const OVERRIDE: SpreadMeasure = { ...QTY, id: 'ovr' };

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
      { id: 'qty', aggregation: sumRule() },
      { id: 'price', aggregation: { default: 'average' } },
      { id: 'base', aggregation: sumRule() },
      { id: 'ovr', aggregation: sumRule(), overrideOf: 'base' },
    ],
    new Map([
      ['qty', Float64Array.from(ROWS.flat())],
      ['price', Float64Array.from(ROWS.flat())],
      ['base', Float64Array.from(ROWS.flat())],
      ['ovr', new Float64Array(12).fill(Number.NaN)],
    ]),
  );
}

function hold(cube: ScenarioCube, measureId: string, cells: Array<[number, number]>): void {
  cube.applyHoldChanges(cells.map(([row, week]) => ({ measureId, row, week, held: true })));
}

function ok(cube: ScenarioCube, result: SpreadResult): SpreadApplied {
  expect(result.ok).toBe(true);
  const value = result as SpreadApplied;
  cube.applyEdits(value.edits);
  return value;
}

function spread(
  cube: ScenarioCube,
  target: number | null,
  extra: Partial<Parameters<typeof spreadEdit>[1]> = {},
) {
  return spreadEdit(cube, {
    measure: QTY,
    tuple: LAPTOPS_X,
    period: Q1,
    target,
    ...extra,
  });
}

describe('spreading around held leaves (D23)', () => {
  it('keeps held leaves and spreads the remainder over the open ones, hitting the target exactly', () => {
    const cube = build();
    hold(cube, 'qty', [
      [A_X, 0],
      [B_X, 3],
    ]); // 60 and 25 held; the other six leaves add up to 120
    expect(cube.cell('qty', LAPTOPS_X, Q1)).toBe(205);
    const result = ok(cube, spread(cube, 385, { expectedValue: 205 }));
    expect(result.method).toBe('proportional');
    expect(result.heldCount).toBe(2);
    expect(result.leafCount).toBe(8);
    expect(result.factor).toBe(2.5); // (385 - 85) / 120
    expect(cube.baseValue('qty', A_X, 0)).toBe(60);
    expect(cube.baseValue('qty', B_X, 3)).toBe(25);
    expect(cube.cell('qty', LAPTOPS_X, Q1)).toBe(385);
    expect(result.resultingValue).toBe(385);
  });

  it('uses the equal fallback over the open leaves when they are all zero', () => {
    const cube = build();
    const zeroes = [A_X, B_X].flatMap((row) =>
      [0, 1, 2, 3]
        .filter((week) => !(row === A_X && week === 0))
        .map((week) => ({ measureId: 'qty', row, week, value: 0 })),
    );
    cube.applyEdits(zeroes);
    hold(cube, 'qty', [[A_X, 0]]); // 60 held, 7 open leaves at 0 in Laptops × X
    const result = ok(cube, spread(cube, 100));
    expect(result.method).toBe('equal');
    expect(result.heldCount).toBe(1);
    expect(cube.baseValue('qty', A_X, 0)).toBe(60);
    expect(cube.cell('qty', LAPTOPS_X, Q1)).toBe(100);
    const open = [A_X, B_X].flatMap((row) => [0, 1, 2, 3].map((week) => [row, week] as const));
    const values = open
      .filter(([row, week]) => !(row === A_X && week === 0))
      .map(([row, week]) => cube.baseValue('qty', row, week) as number);
    expect(Math.max(...values) - Math.min(...values)).toBeLessThanOrEqual(1);
  });

  it('rejects a non-sum spread over held leaves with held_in_scope', () => {
    const cube = build();
    hold(cube, 'price', [[A_X, 0]]);
    expect(spread(cube, 50, { measure: PRICE })).toMatchObject({
      ok: false,
      reason: 'held_in_scope',
    });
  });

  it('rejects an edit when every leaf in scope is held', () => {
    const cube = build();
    hold(
      cube,
      'qty',
      [A_X, A_Y, B_X].flatMap((row) => [0, 1, 2, 3].map((week): [number, number] => [row, week])),
    );
    const result = spread(cube, 50);
    expect(result).toMatchObject({ ok: false, reason: 'held_in_scope' });
    expect((result as { message: string }).message).toMatch(/every cell in the selection is held/);
  });

  it('gives closed weeks precedence over holds in the rejection reason', () => {
    const cube = build();
    hold(cube, 'price', [[A_X, 2]]);
    expect(spread(cube, 50, { measure: PRICE, lockedWeekCount: 1 })).toMatchObject({
      ok: false,
      reason: 'locked_in_scope',
    });
    const all = build();
    hold(
      all,
      'qty',
      [A_X, A_Y, B_X].flatMap((row) => [1, 2, 3].map((week): [number, number] => [row, week])),
    );
    const result = spread(all, 50, { lockedWeekCount: 1 });
    expect(result).toMatchObject({ ok: false, reason: 'locked_in_scope' });
    expect((result as { message: string }).message).toMatch(/closed period or held/);
  });

  it('combines closed weeks and held leaves for a sum measure', () => {
    const cube = build();
    hold(cube, 'qty', [[B_X, 3]]);
    // Closed: W1 of every row (60 + 7 + 40 = 107). Held: B×X W4 = 25. Open: the other 8 leaves.
    const result = ok(cube, spread(cube, 300, { lockedWeekCount: 1 }));
    expect(result.heldCount).toBe(1);
    expect(cube.cell('qty', LAPTOPS_X, Q1)).toBe(300);
    expect(cube.baseValue('qty', A_X, 0)).toBe(60);
    expect(cube.baseValue('qty', B_X, 3)).toBe(25);
  });

  it('does not count held leaves in closed weeks as held', () => {
    const cube = build();
    hold(cube, 'qty', [[A_X, 0]]);
    const result = ok(cube, spread(cube, 300, { lockedWeekCount: 1 }));
    expect(result.heldCount).toBe(0);
  });

  it('edits a held leaf directly and leaves the hold in place', () => {
    const cube = build();
    hold(cube, 'qty', [[A_X, 0]]);
    const result = ok(cube, spread(cube, 99, { tuple: [2, 1], period: 2 }));
    expect(result.method).toBe('set');
    expect(result.heldCount).toBe(0);
    expect(cube.baseValue('qty', A_X, 0)).toBe(99);
    expect(cube.isHeld('qty', A_X, 0)).toBe(true);
  });

  it('ignores the holds of another measure', () => {
    const cube = build();
    hold(cube, 'price', [[A_X, 0]]);
    const result = ok(cube, spread(cube, 410));
    expect(result.heldCount).toBe(0);
    expect(result.factor).toBe(2);
  });

  it('spreads an override measure over the effective values of the open leaves', () => {
    const cube = build();
    ok(cube, spread(cube, 99, { measure: OVERRIDE, tuple: [2, 1], period: 2 })); // A×X W1: 60 → 99
    hold(cube, 'ovr', [[A_X, 0]]);
    const result = ok(cube, spread(cube, 405, { measure: OVERRIDE }));
    expect(result.heldCount).toBe(1);
    expect(cube.effectiveValue('ovr', A_X, 0)).toBe(99);
    expect(cube.cell('ovr', LAPTOPS_X, Q1)).toBe(405);
    // Held leaves get no override from the spread; the other leaves all do.
    expect(cube.baseValue('ovr', A_X, 1)).not.toBeNull();
  });

  it('leaves the cube unchanged after a dry run with holds', () => {
    const cube = build();
    hold(cube, 'qty', [[A_X, 0]]);
    spread(cube, 300, { dryRun: true });
    expect(cube.cell('qty', LAPTOPS_X, Q1)).toBe(205);
  });
});

describe('clearing overrides around held leaves (D23)', () => {
  const clear = (cube: ScenarioCube, extra: Partial<Parameters<typeof clearOverrides>[1]> = {}) =>
    clearOverrides(cube, { measure: OVERRIDE, tuple: LAPTOPS_X, period: Q1, ...extra });

  it('keeps the overrides of held leaves and counts them', () => {
    const cube = build();
    ok(cube, spread(cube, 410, { measure: OVERRIDE }));
    hold(cube, 'ovr', [
      [A_X, 0],
      [B_X, 2],
    ]);
    const result = ok(cube, clear(cube));
    expect(result.method).toBe('clear');
    expect(result.heldCount).toBe(2);
    expect(result.changedCells).toBe(6);
    expect(cube.baseValue('ovr', A_X, 0)).toBe(120);
    expect(cube.baseValue('ovr', B_X, 2)).toBe(30);
    expect(cube.baseValue('ovr', A_X, 1)).toBeNull();
    expect(cube.overrideFlags('ovr', LAPTOPS_X, Q1)).toBe(1);
  });

  it('clears a single held leaf, as a direct edit', () => {
    const cube = build();
    ok(cube, spread(cube, 99, { measure: OVERRIDE, tuple: [2, 1], period: 2 }));
    hold(cube, 'ovr', [[A_X, 0]]);
    const result = ok(cube, clear(cube, { tuple: [2, 1], period: 2 }));
    expect(result.heldCount).toBe(0);
    expect(cube.baseValue('ovr', A_X, 0)).toBeNull();
    expect(cube.isHeld('ovr', A_X, 0)).toBe(true);
  });
});
