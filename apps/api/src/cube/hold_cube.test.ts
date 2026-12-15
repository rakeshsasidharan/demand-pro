import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ScenarioCube } from './scenario_cube';
import { randomCube } from './test_support';

function holdCube(seed: number) {
  const source = randomCube({
    seed,
    dimensionCount: 2,
    maxDepth: 2,
    maxFanOut: 3,
    years: 1,
    weeksPerYear: 4,
    aggregations: { qty: { default: 'sum' } },
  });
  const cube = new ScenarioCube(
    source.structure,
    [{ id: 'qty', aggregation: { default: 'sum' } }],
    new Map([['qty', Float64Array.from(source.values.get('qty') as Float64Array)]]),
  );
  return { source, cube };
}

/** The root tuple and the "All time" period of a cube. */
function roots(cube: ScenarioCube) {
  const { structure } = cube;
  return {
    tuple: structure.dimensions.map((dimension) => dimension.roots[0] as number),
    period: structure.time.roots[0] as number,
  };
}

describe('holds in the cube (D23)', () => {
  it('starts without holds', () => {
    const { cube } = holdCube(1);
    const { tuple, period } = roots(cube);
    expect(cube.heldLeafCount('qty')).toBe(0);
    expect(cube.isHeld('qty', 0, 0)).toBe(false);
    expect(cube.holdFlags('qty', tuple, period)).toBe(0);
    expect(cube.heldCells().size).toBe(0);
  });

  it('holds and releases leaf cells and counts them', () => {
    const { cube } = holdCube(2);
    cube.applyHoldChanges([
      { measureId: 'qty', row: 0, week: 1, held: true },
      { measureId: 'qty', row: 0, week: 1, held: true },
      { measureId: 'qty', row: 1, week: 2, held: true },
    ]);
    expect(cube.heldLeafCount('qty')).toBe(2);
    expect(cube.isHeld('qty', 0, 1)).toBe(true);
    expect(cube.isHeld('qty', 0, 2)).toBe(false);
    expect([...(cube.heldCells().get('qty') ?? [])]).toEqual([
      { row: 0, week: 1 },
      { row: 1, week: 2 },
    ]);
    cube.applyHoldChanges([{ measureId: 'qty', row: 0, week: 1, held: false }]);
    expect(cube.heldLeafCount('qty')).toBe(1);
    cube.applyHoldChanges([
      { measureId: 'qty', row: 1, week: 2, held: false },
      { measureId: 'qty', row: 3, week: 0, held: false },
    ]);
    expect(cube.heldLeafCount('qty')).toBe(0);
    expect(cube.heldCells().size).toBe(0);
  });

  it('rejects holds outside the cube or on an unknown measure', () => {
    const { cube } = holdCube(3);
    const { rowCount, weekCount } = cube.structure;
    expect(() =>
      cube.applyHoldChanges([{ measureId: 'nope', row: 0, week: 0, held: true }]),
    ).toThrow(/unknown measure/);
    expect(() =>
      cube.applyHoldChanges([{ measureId: 'qty', row: rowCount, week: 0, held: true }]),
    ).toThrow(/outside the cube/);
    expect(() =>
      cube.applyHoldChanges([{ measureId: 'qty', row: 0, week: weekCount, held: true }]),
    ).toThrow(/outside the cube/);
  });

  it('replaces the whole hold set', () => {
    const { cube } = holdCube(4);
    cube.applyHoldChanges([{ measureId: 'qty', row: 0, week: 0, held: true }]);
    cube.replaceHolds(
      new Map([
        [
          'qty',
          [
            { row: 1, week: 1 },
            { row: 2, week: 3 },
          ],
        ],
      ]),
    );
    expect(cube.isHeld('qty', 0, 0)).toBe(false);
    expect(cube.heldLeafCount('qty')).toBe(2);
    cube.replaceHolds(new Map());
    expect(cube.heldLeafCount('qty')).toBe(0);
  });

  it('flags a leaf with 12, an aggregate with some held leaves with 4 and none with 0', () => {
    const { cube } = holdCube(5);
    const { structure } = cube;
    const { tuple, period } = roots(cube);
    const rowTuple = (row: number) =>
      structure.dimensions.map((dimension, d) => {
        const position = structure.positions[row * structure.stride + d] as number;
        return [...Array(dimension.size).keys()].find(
          (member) => dimension.isLeaf[member] === 1 && dimension.leafLo[member] === position,
        ) as number;
      });
    const weekMember = (week: number) =>
      [...Array(structure.time.size).keys()].find(
        (member) => structure.time.isLeaf[member] === 1 && structure.time.leafLo[member] === week,
      ) as number;
    cube.applyHoldChanges([{ measureId: 'qty', row: 0, week: 1, held: true }]);
    expect(cube.holdFlags('qty', rowTuple(0), weekMember(1))).toBe(12);
    expect(cube.holdFlags('qty', rowTuple(0), weekMember(0))).toBe(0);
    expect(cube.holdFlags('qty', tuple, period)).toBe(4);
    expect(cube.holdFlags('qty', tuple, weekMember(1))).toBe(4);
    expect(cube.holdFlags('qty', tuple, weekMember(2))).toBe(0);
  });

  it('flags an aggregate with 12 only when every leaf under it is held', () => {
    const { cube } = holdCube(6);
    const { tuple, period } = roots(cube);
    const { rowCount, weekCount } = cube.structure;
    const all = [...Array(rowCount * weekCount).keys()].map((at) => ({
      measureId: 'qty',
      row: Math.floor(at / weekCount),
      week: at % weekCount,
      held: true,
    }));
    cube.applyHoldChanges(all.slice(1));
    expect(cube.holdFlags('qty', tuple, period)).toBe(4);
    cube.applyHoldChanges(all.slice(0, 1));
    expect(cube.holdFlags('qty', tuple, period)).toBe(12);
    cube.applyHoldChanges([{ measureId: 'qty', row: 0, week: 0, held: false }]);
    expect(cube.holdFlags('qty', tuple, period)).toBe(4);
  });

  it('serves fresh held counts after a hold changes, not cached ones', () => {
    const { cube } = holdCube(7);
    const { tuple } = roots(cube);
    cube.applyHoldChanges([{ measureId: 'qty', row: 0, week: 0, held: true }]);
    expect((cube.heldCounts('qty', tuple)[0] as number) >= 1).toBe(true);
    const before = cube.heldCounts('qty', tuple)[0] as number;
    cube.applyHoldChanges([{ measureId: 'qty', row: 1, week: 0, held: true }]);
    expect(cube.heldCounts('qty', tuple)[0]).toBe(before + 1);
    cube.applyHoldChanges([
      { measureId: 'qty', row: 0, week: 0, held: false },
      { measureId: 'qty', row: 1, week: 0, held: false },
    ]);
    expect(cube.heldCounts('qty', tuple)[0]).toBe(0);
  });

  it('counts the memory of the hold flags', () => {
    const { cube } = holdCube(8);
    const before = cube.memoryBytes();
    cube.applyHoldChanges([{ measureId: 'qty', row: 0, week: 0, held: true }]);
    expect(cube.memoryBytes()).toBeGreaterThan(before);
  });

  it('never changes a value or an aggregate (property)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 50 }),
        fc.array(fc.tuple(fc.nat(100), fc.nat(3), fc.boolean()), { maxLength: 30 }),
        (seed, holds) => {
          const { cube } = holdCube(seed);
          const { tuple, period } = roots(cube);
          const total = cube.cell('qty', tuple, period);
          const { rowCount } = cube.structure;
          cube.applyHoldChanges(
            holds.map(([row, week, held]) => ({
              measureId: 'qty',
              row: row % rowCount,
              week,
              held,
            })),
          );
          expect(cube.cell('qty', tuple, period)).toBe(total);
        },
      ),
      { numRuns: 50 },
    );
  });
});
