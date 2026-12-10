import { BUILT_IN_AGGREGATORS } from '@demandpro/aggregation';
import type { Aggregation, AggregationRule } from '@demandpro/domain';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { LruCache } from './lru';
import { prng, randomCube, randomTuple, type RandomCube } from './test_support';
import { buildCubeStructure } from './structure';
import { ScenarioCube } from './scenario_cube';
import { buildDimensionIndex } from '@demandpro/hierarchy';
import { timeMembers } from './test_support';

const UNIFORM: AggregationRule[] = ['sum', 'average', 'min', 'max', 'weightedAverage'];

function aggregationsFor(rule: AggregationRule): Record<string, Aggregation> {
  return {
    m: rule === 'weightedAverage' ? { default: rule, weightMeasureId: 'w' } : { default: rule },
    w: { default: 'sum' },
  };
}

/** The brute-force answer: fold every base cell in scope with the built-in aggregator. */
function brute(
  fixture: RandomCube,
  rule: AggregationRule,
  tuple: readonly number[],
  weekLo: number,
  weekHi: number,
): number | null {
  const aggregator = BUILT_IN_AGGREGATORS[rule as keyof typeof BUILT_IN_AGGREGATORS];
  const { structure } = fixture;
  const values = fixture.values.get('m') as Float64Array;
  const weights = fixture.values.get('w') as Float64Array;
  let state = aggregator.init();
  for (let row = 0; row < structure.rowCount; row += 1) {
    const inside = fixture.dimensions.every((dimension, d) => {
      const position = structure.positions[row * structure.stride + d] as number;
      const member = tuple[d] as number;
      return (
        position >= (dimension.leafLo[member] as number) &&
        position < (dimension.leafHi[member] as number)
      );
    });
    if (!inside) {
      continue;
    }
    for (let week = weekLo; week < weekHi; week += 1) {
      const value = values[row * structure.weekCount + week] as number;
      const weight = weights[row * structure.weekCount + week] as number;
      state = aggregator.add(
        state,
        Number.isNaN(value) ? null : value,
        Number.isNaN(weight) ? null : weight,
      );
    }
  }
  return aggregator.finalize(state);
}

function close(actual: number | null, expected: number | null): void {
  if (expected === null) {
    expect(actual).toBeNull();
  } else {
    expect(actual).not.toBeNull();
    expect(Math.abs((actual as number) - expected)).toBeLessThanOrEqual(
      1e-9 * Math.max(1, Math.abs(expected)),
    );
  }
}

describe('scope resolution', () => {
  it('matches a brute-force scan for any member tuple at any level', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100_000 }), (seed) => {
        const fixture = randomCube({
          seed,
          dimensionCount: 3,
          aggregations: aggregationsFor('sum'),
        });
        const cube = fixture.cube();
        const random = prng(seed + 1);
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const tuple = randomTuple(random, fixture.dimensions);
          const expected: number[] = [];
          for (let row = 0; row < fixture.structure.rowCount; row += 1) {
            const inside = fixture.dimensions.every((dimension, d) => {
              const position = fixture.structure.positions[
                row * fixture.structure.stride + d
              ] as number;
              return (
                position >= (dimension.leafLo[tuple[d] as number] as number) &&
                position < (dimension.leafHi[tuple[d] as number] as number)
              );
            });
            if (inside) {
              expected.push(row);
            }
          }
          expect([...cube.resolveScope(tuple)]).toEqual(expected);
        }
      }),
      { numRuns: 40 },
    );
  });

  it('sorts intersections so the first dimension is contiguous, and rejects bad input', () => {
    const fixture = randomCube({ seed: 7, aggregations: aggregationsFor('sum') });
    const { positions, stride, rowCount } = fixture.structure;
    for (let row = 1; row < rowCount; row += 1) {
      expect(positions[row * stride]).toBeGreaterThanOrEqual(
        positions[(row - 1) * stride] as number,
      );
    }
    const input = {
      cubeId: 'c',
      dimensionIds: ['a'],
      timeDimensionId: 't',
      dimensions: [fixture.dimensions[0]!],
      time: fixture.time,
    };
    expect(() =>
      buildCubeStructure({ ...input, intersections: [{ id: 'x', positions: [999] }] }),
    ).toThrow('outside dimension');
    expect(() =>
      buildCubeStructure({ ...input, intersections: [{ id: 'x', positions: [0, 1] }] }),
    ).toThrow('expected 1');
    expect(() =>
      buildCubeStructure({
        ...input,
        intersections: [
          { id: 'x', positions: [0] },
          { id: 'x', positions: [0] },
        ],
      }),
    ).toThrow('duplicate intersection id');
    expect(() =>
      buildCubeStructure({
        ...input,
        intersections: [
          { id: 'x', positions: [0] },
          { id: 'y', positions: [0] },
        ],
      }),
    ).toThrow('same combination');
    expect(() =>
      buildCubeStructure({ ...input, dimensionIds: [], dimensions: [], intersections: [] }),
    ).toThrow('one dimension index');
  });
});

describe('uniform rules: fast path, general path and brute force agree', () => {
  for (const rule of UNIFORM) {
    it(`${rule}`, () => {
      fc.assert(
        fc.property(fc.integer({ min: 1, max: 100_000 }), (seed) => {
          const fixture = randomCube({ seed, aggregations: aggregationsFor(rule) });
          const fast = fixture.cube();
          const general = fixture.cube({ forceGeneralPath: true });
          const random = prng(seed + 7);
          for (let attempt = 0; attempt < 8; attempt += 1) {
            const tuple = randomTuple(random, fixture.dimensions);
            const period = Math.floor(random() * fixture.time.size);
            const lo = fixture.time.leafLo[period] as number;
            const hi = fixture.time.leafHi[period] as number;
            const expected = brute(fixture, rule, tuple, lo, hi);
            close(fast.cell('m', tuple, period), expected);
            close(general.cell('m', tuple, period), expected);
          }
          const tuple = randomTuple(random, fixture.dimensions);
          const weekly = fast.weeklyVector('m', tuple);
          const weeklyGeneral = general.weeklyVector('m', tuple);
          for (let week = 0; week < fixture.structure.weekCount; week += 1) {
            const expected = brute(fixture, rule, tuple, week, week + 1);
            close(Number.isNaN(weekly[week] as number) ? null : (weekly[week] as number), expected);
            close(
              Number.isNaN(weeklyGeneral[week] as number) ? null : (weeklyGeneral[week] as number),
              expected,
            );
          }
        }),
        { numRuns: 25 },
      );
    });
  }

  it('treats null as missing and zero as a value', () => {
    const fixture = randomCube({ seed: 3, aggregations: aggregationsFor('sum'), nullShare: 0 });
    const cube = fixture.cube();
    const root = fixture.dimensions.map(() => 0);
    const values = fixture.values.get('m') as Float64Array;
    values.fill(Number.NaN);
    const empty = new ScenarioCube(fixture.structure, fixture.measures, fixture.values);
    expect(empty.cell('m', root, 0)).toBeNull();
    expect(empty.weeklyVector('m', root).every((value) => Number.isNaN(value))).toBe(true);
    values[0] = 0;
    const withZero = new ScenarioCube(fixture.structure, fixture.measures, fixture.values);
    expect(withZero.cell('m', root, 0)).toBe(0);
    expect(cube.cell('m', root, 0)).not.toBeNull();
  });

  it('returns null for an empty scope', () => {
    const fixture = randomCube({ seed: 11, aggregations: aggregationsFor('max'), density: 0.05 });
    const cube = fixture.cube();
    let empties = 0;
    const random = prng(1);
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const tuple = randomTuple(random, fixture.dimensions);
      if (cube.resolveScope(tuple).length === 0) {
        empties += 1;
        expect(cube.cell('m', tuple, 0)).toBeNull();
      }
    }
    expect(empties).toBeGreaterThan(0);
  });
});

describe('mixed rules and custom order (general path)', () => {
  /** One dimension with leaves A, B and a two-week horizon. */
  function inventory(aggregation: Aggregation): ScenarioCube {
    const dimension = buildDimensionIndex({
      ids: ['0', '1', '2'],
      codes: ['ALL', 'A', 'B'],
      names: ['All', 'A', 'B'],
      parentIndex: [-1, 0, 0],
      levelIndex: [0, 1, 1],
      sortOrder: [0, 1, 2],
      isLeaf: [false, true, true],
    });
    const time = buildDimensionIndex(timeMembers(1, 3));
    const structure = buildCubeStructure({
      cubeId: 'c',
      dimensionIds: ['d0'],
      timeDimensionId: 'time',
      dimensions: [dimension],
      time,
      intersections: [
        { id: 'a', positions: [0] },
        { id: 'b', positions: [1] },
      ],
    });
    // rows: A = 10, 20, 30 ; B = 1, 2, NaN
    const values = new Map([['inv', Float64Array.from([10, 20, 30, 1, 2, Number.NaN])]]);
    return new ScenarioCube(structure, [{ id: 'inv', aggregation }], values);
  }

  it('sums over the dimension and takes the last week for time (inventory)', () => {
    const cube = inventory({ default: 'sum', overrides: [{ dimensionId: 'time', rule: 'last' }] });
    // the default order collapses the dimension first (11, 22, 30 per week), then takes the last week
    expect(cube.cellOverWeeks('inv', [0], 0, 3)).toBe(30);
    expect(cube.cellOverWeeks('inv', [0], 0, 1)).toBe(11);
    expect(cube.cellOverWeeks('inv', [0], 0, 2)).toBe(22);
    expect(cube.weeklyVector('inv', [0])).toEqual(Float64Array.from([11, 22, 30]));
  });

  it('takes the last week per leaf first when the order says so (B has no data in its last week)', () => {
    const cube = inventory({
      default: 'sum',
      overrides: [{ dimensionId: 'time', rule: 'last' }],
      order: ['time', 'd0'],
    });
    // A -> 30, B -> 2 (its last non-null week), summed: 32
    expect(cube.cellOverWeeks('inv', [0], 0, 3)).toBe(32);
  });

  it('honours aggregation.order: dimension first, then time, versus time first', () => {
    const timeThenDimension = inventory({
      default: 'sum',
      overrides: [{ dimensionId: 'time', rule: 'max' }],
      order: ['time', 'd0'],
    });
    // per leaf the max over weeks (A 30, B 2), then summed over the dimension
    expect(timeThenDimension.cellOverWeeks('inv', [0], 0, 3)).toBe(32);
    const dimensionThenTime = inventory({
      default: 'sum',
      overrides: [{ dimensionId: 'time', rule: 'max' }],
      order: ['d0', 'time'],
    });
    // per week the sum over leaves (11, 22, 30), then the max over weeks
    expect(dimensionThenTime.cellOverWeeks('inv', [0], 0, 3)).toBe(30);
  });

  it('first and last are positional in dimension order and skip nulls', () => {
    const first = inventory({ default: 'first' });
    expect(first.cellOverWeeks('inv', [0], 0, 3)).toBe(10);
    const last = inventory({ default: 'last' });
    // dimension d0 is collapsed first: last leaf with data per week (B: 1, 2, then A: 30), then last week
    expect(last.cellOverWeeks('inv', [0], 0, 3)).toBe(30);
    expect(last.cellOverWeeks('inv', [1], 0, 3)).toBe(30);
    expect(last.cellOverWeeks('inv', [2], 0, 3)).toBe(2);
  });

  it('weights a weightedAverage across a mixed order', () => {
    const dimension = buildDimensionIndex({
      ids: ['0', '1', '2'],
      codes: ['ALL', 'A', 'B'],
      names: ['All', 'A', 'B'],
      parentIndex: [-1, 0, 0],
      levelIndex: [0, 1, 1],
      sortOrder: [0, 1, 2],
      isLeaf: [false, true, true],
    });
    const time = buildDimensionIndex(timeMembers(1, 2));
    const structure = buildCubeStructure({
      cubeId: 'c',
      dimensionIds: ['d0'],
      timeDimensionId: 'time',
      dimensions: [dimension],
      time,
      intersections: [
        { id: 'a', positions: [0] },
        { id: 'b', positions: [1] },
      ],
    });
    const values = new Map([
      ['price', Float64Array.from([10, 20, 30, 40])],
      ['units', Float64Array.from([1, 3, 1, 1])],
    ]);
    const cube = new ScenarioCube(
      structure,
      [
        {
          id: 'price',
          aggregation: {
            default: 'weightedAverage',
            weightMeasureId: 'units',
            overrides: [{ dimensionId: 'time', rule: 'sum' }],
          },
        },
        { id: 'units', aggregation: { default: 'sum' } },
      ],
      values,
    );
    // dimension first: week 0 = (10*1 + 30*1)/2 = 20 ; week 1 = (20*3 + 40*1)/4 = 25 ; then sum over weeks = 45
    expect(cube.cellOverWeeks('price', [0], 0, 2)).toBeCloseTo(45, 12);
  });

  it('rejects a weighted measure whose weight is not loaded', () => {
    const fixture = randomCube({
      seed: 1,
      aggregations: { m: { default: 'weightedAverage', weightMeasureId: 'nope' } },
    });
    expect(() => fixture.cube()).toThrow('weighted by "nope"');
  });
});

describe('edits and invalidation', () => {
  const aggregations: Record<string, Aggregation> = {
    sum: { default: 'sum' },
    avg: { default: 'average' },
    w: { default: 'sum' },
    wavg: { default: 'weightedAverage', weightMeasureId: 'w' },
    inv: { default: 'sum', overrides: [{ dimensionId: 'time', rule: 'last' }] },
  };

  it('incremental edits give the same cells as a full rebuild', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100_000 }), (seed) => {
        const fixture = randomCube({ seed, aggregations });
        const incremental = fixture.cube();
        const random = prng(seed + 3);
        const queries = Array.from({ length: 12 }, () => ({
          tuple: randomTuple(random, fixture.dimensions),
          period: Math.floor(random() * fixture.time.size),
          measure: ['sum', 'avg', 'wavg', 'inv'][Math.floor(random() * 4)] as string,
        }));
        // Warm the caches, then edit, then compare with a cube built from the edited data.
        for (const query of queries) {
          incremental.cell(query.measure, query.tuple, query.period);
        }
        const rebuilt = fixture.values;
        const edits = Array.from({ length: 10 }, () => ({
          measureId: ['sum', 'avg', 'w', 'inv'][Math.floor(random() * 4)] as string,
          row: Math.floor(random() * fixture.structure.rowCount),
          week: Math.floor(random() * fixture.structure.weekCount),
          value: random() < 0.2 ? null : Math.floor(random() * 100),
        }));
        incremental.applyEdits(edits);
        for (const edit of edits) {
          (rebuilt.get(edit.measureId) as Float64Array)[
            edit.row * fixture.structure.weekCount + edit.week
          ] = edit.value ?? Number.NaN;
        }
        const fresh = new ScenarioCube(fixture.structure, fixture.measures, rebuilt);
        for (const query of queries) {
          const expected = fresh.cell(query.measure, query.tuple, query.period);
          const actual = incremental.cell(query.measure, query.tuple, query.period);
          close(actual, expected);
        }
      }),
      { numRuns: 40 },
    );
  });

  it('keeps cached aggregates that do not overlap the edit and drops the ones that do', () => {
    const fixture = randomCube({
      seed: 5,
      dimensionCount: 2,
      maxDepth: 2,
      maxFanOut: 3,
      density: 1,
      aggregations,
    });
    const cube = fixture.cube();
    const [first, second] = fixture.dimensions;
    // leaf positions 0 and the last in the first dimension are different leaves
    const lastLeaf = first!.leafCount - 1;
    const memberOf = (dimension: typeof first, position: number): number =>
      (dimension as NonNullable<typeof first>).leafMembers[position] as number;
    const left = [memberOf(first, 0), 0];
    const right = [memberOf(first, lastLeaf), 0];
    expect(first!.leafCount).toBeGreaterThan(1);
    cube.weeklyVector('sum', left);
    cube.weeklyVector('sum', right);
    expect(cube.cachedAggregates).toBe(4); // each vector caches its partials and its finalized weeks
    const row = [...cube.resolveScope(left)][0] as number;
    cube.applyEdits([{ measureId: 'sum', row, week: 0, value: 5 }]);
    expect(cube.cachedAggregates).toBe(2);
    expect(cube.weeklyVector('sum', left)[0]).toBeDefined();
    expect(second!.leafCount).toBeGreaterThan(0);
    // another measure's edit leaves a plain sum alone
    cube.applyEdits([{ measureId: 'avg', row, week: 0, value: 5 }]);
    expect(cube.cachedAggregates).toBe(4);
  });

  it('drops dependants of a changed weight measure', () => {
    const fixture = randomCube({ seed: 9, density: 1, aggregations });
    const cube = fixture.cube();
    const root = fixture.dimensions.map(() => 0);
    const before = cube.cell('wavg', root, 0);
    const row = 0;
    const weekly = cube.weeklyVector('wavg', root);
    expect(weekly).toBeDefined();
    cube.applyEdits([{ measureId: 'w', row, week: 0, value: 1000 }]);
    const values = new Map(
      [...fixture.values].map(([id, column]) => [id, Float64Array.from(column)]),
    );
    (values.get('w') as Float64Array)[0] = 1000;
    const fresh = new ScenarioCube(fixture.structure, fixture.measures, values);
    close(cube.cell('wavg', root, 0), fresh.cell('wavg', root, 0));
    expect(before === null || typeof before === 'number').toBe(true);
  });

  it('validates edits', () => {
    const fixture = randomCube({ seed: 2, aggregations });
    const cube = fixture.cube();
    expect(() => cube.applyEdits([{ measureId: 'sum', row: -1, week: 0, value: 1 }])).toThrow(
      'outside the cube',
    );
    expect(() => cube.applyEdits([{ measureId: 'nope', row: 0, week: 0, value: 1 }])).toThrow(
      'unknown measure',
    );
    expect(() =>
      cube.applyEdits([{ measureId: 'sum', row: 0, week: 0, value: Number.POSITIVE_INFINITY }]),
    ).toThrow('finite');
    cube.applyEdits([]);
    expect(cube.baseValue('sum', 0, 0)).toBe(
      fixture.values.get('sum')?.[0] === undefined ||
        Number.isNaN(fixture.values.get('sum')?.[0] as number)
        ? null
        : fixture.values.get('sum')?.[0],
    );
    expect(cube.memoryBytes()).toBeGreaterThan(0);
  });
});

describe('constructor and arguments', () => {
  it('rejects mismatched value arrays and bad scopes', () => {
    const fixture = randomCube({ seed: 4, aggregations: aggregationsFor('sum') });
    expect(() => new ScenarioCube(fixture.structure, fixture.measures, new Map())).toThrow(
      'no values for measure',
    );
    expect(
      () =>
        new ScenarioCube(
          fixture.structure,
          fixture.measures,
          new Map([
            ['m', new Float64Array(1)],
            ['w', new Float64Array(1)],
          ]),
        ),
    ).toThrow('expected');
    const cube = fixture.cube();
    expect(() => cube.resolveScope([0])).toThrow('a scope needs 2 members');
    expect(() => cube.resolveScope([9999, 0])).toThrow('unknown member');
    expect(() => cube.cell('m', [0, 0], 9999)).toThrow('unknown period');
    expect(() => cube.cellOverWeeks('m', [0, 0], 0, 9999)).toThrow('outside the horizon');
    expect(() => cube.cell('nope', [0, 0], 0)).toThrow('unknown measure');
    cube.version = 7;
    expect(cube.version).toBe(7);
    expect(cube.measureIds()).toEqual(['m', 'w']);
  });
});

describe('LruCache', () => {
  it('evicts the least recently used entry', () => {
    const cache = new LruCache<string, number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.get('a')).toBe(1);
    cache.set('c', 3);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.size).toBe(2);
    expect(cache.deleteWhere((value) => value === 1)).toBe(1);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(() => new LruCache(0)).toThrow('positive whole number');
  });
});
