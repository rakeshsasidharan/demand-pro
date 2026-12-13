import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ScenarioCube, type CellEdit, type CubeMeasure } from './scenario_cube';
import { prng, randomCube } from './test_support';

const RULES = ['sum', 'average', 'min', 'max', 'first', 'last'] as const;

/** A cube with a baseline measure `base` and an override measure `ovr` (no overrides yet). */
function overrideCube(seed: number, rule: (typeof RULES)[number], forceGeneralPath = false) {
  const source = randomCube({
    seed,
    dimensionCount: 2,
    maxDepth: 2,
    maxFanOut: 3,
    years: 1,
    weeksPerYear: 4,
    aggregations: { base: { default: rule } },
  });
  const measures: CubeMeasure[] = [
    { id: 'base', aggregation: { default: rule } },
    { id: 'ovr', aggregation: { default: rule }, overrideOf: 'base' },
  ];
  const base = source.values.get('base') as Float64Array;
  const values = new Map([
    ['base', Float64Array.from(base)],
    ['ovr', new Float64Array(base.length).fill(Number.NaN)],
  ]);
  return {
    source,
    measures,
    base,
    cube: new ScenarioCube(source.structure, measures, values, { forceGeneralPath }),
  };
}

/** The reference: a plain cube whose only measure holds the effective leaf values. */
function reference(
  source: ReturnType<typeof overrideCube>['source'],
  rule: (typeof RULES)[number],
  effective: Float64Array,
  forceGeneralPath: boolean,
): ScenarioCube {
  return new ScenarioCube(
    source.structure,
    [{ id: 'eff', aggregation: { default: rule } }],
    new Map([['eff', effective]]),
    { forceGeneralPath },
  );
}

describe('override measures in the cube (D21)', () => {
  it('shows the baseline until a leaf has an override, and the baseline again once it is cleared', () => {
    const { cube, base } = overrideCube(1, 'sum');
    const weekCount = cube.structure.weekCount;
    const at = (row: number, week: number) => row * weekCount + week;
    const leaf = [...Array(cube.structure.rowCount).keys()].find(
      (row) => !Number.isNaN(base[at(row, 1)] as number),
    ) as number;

    expect(cube.isOverrideMeasure('ovr')).toBe(true);
    expect(cube.isOverrideMeasure('base')).toBe(false);
    expect(cube.effectiveValue('ovr', leaf, 1)).toBe(base[at(leaf, 1)]);
    expect(cube.baseValue('ovr', leaf, 1)).toBeNull();

    cube.applyEdits([{ measureId: 'ovr', row: leaf, week: 1, value: 999 }]);
    expect(cube.baseValue('ovr', leaf, 1)).toBe(999);
    expect(cube.effectiveValue('ovr', leaf, 1)).toBe(999);
    expect(cube.effectiveValue('base', leaf, 1)).toBe(base[at(leaf, 1)]);

    cube.applyEdits([{ measureId: 'ovr', row: leaf, week: 1, value: null }]);
    expect(cube.baseValue('ovr', leaf, 1)).toBeNull();
    expect(cube.effectiveValue('ovr', leaf, 1)).toBe(base[at(leaf, 1)]);
  });

  it('passes baseline changes through to leaves without an override only', () => {
    const { cube } = overrideCube(2, 'sum');
    cube.applyEdits([
      { measureId: 'ovr', row: 0, week: 0, value: 5 },
      { measureId: 'base', row: 0, week: 0, value: 100 },
      { measureId: 'base', row: 0, week: 1, value: 200 },
    ]);
    expect(cube.effectiveValue('ovr', 0, 0)).toBe(5);
    expect(cube.effectiveValue('ovr', 0, 1)).toBe(200);
    cube.applyEdits([{ measureId: 'base', row: 0, week: 1, value: null }]);
    expect(cube.effectiveValue('ovr', 0, 1)).toBeNull();
  });

  it('drops cached aggregates of the override measure when its baseline changes', () => {
    const { cube } = overrideCube(3, 'sum');
    const root = cube.structure.dimensions.map((d) => d.roots[0] as number);
    const before = cube.cellOverWeeks('ovr', root, 0, cube.structure.weekCount);
    cube.applyEdits([{ measureId: 'base', row: 0, week: 0, value: 12345 }]);
    const after = cube.cellOverWeeks('ovr', root, 0, cube.structure.weekCount);
    expect(after).not.toBe(before);
    const reread = overrideCube(3, 'sum').cube;
    reread.applyEdits([{ measureId: 'base', row: 0, week: 0, value: 12345 }]);
    expect(after).toBe(reread.cellOverWeeks('ovr', root, 0, reread.structure.weekCount));
  });

  it('reports override flags: none, some and all leaves of a cell', () => {
    const { cube } = overrideCube(4, 'sum');
    const { time, stride } = cube.structure;
    const root = cube.structure.dimensions.map((d) => d.roots[0] as number);
    const allTime = time.roots[0] as number;
    const week = time.leafLo.findIndex((lo, member) => time.isLeaf[member] === 1 && lo === 0);
    expect(cube.overrideFlags('ovr', root, allTime)).toBe(0);
    expect(cube.overrideFlags('base', root, allTime)).toBe(0);

    cube.applyEdits([{ measureId: 'ovr', row: 0, week: 0, value: 1 }]);
    expect(cube.overrideFlags('ovr', root, allTime)).toBe(1);
    expect(cube.overrideFlags('base', root, allTime)).toBe(0);

    // The leaf cell itself: a row's own members and its first week.
    const leafTuple = Array.from(
      { length: stride },
      (_, d) =>
        cube.structure.dimensions[d]?.leafLo.findIndex(
          (lo, member) =>
            cube.structure.dimensions[d]?.isLeaf[member] === 1 &&
            lo === cube.structure.positions[d],
        ) as number,
    );
    expect(cube.overrideFlags('ovr', leafTuple, week)).toBe(3);

    // Every leaf of the scope overridden: bits 1 and 2.
    const edits: CellEdit[] = [];
    for (let row = 0; row < cube.structure.rowCount; row += 1) {
      for (let w = 0; w < cube.structure.weekCount; w += 1) {
        edits.push({ measureId: 'ovr', row, week: w, value: 7 });
      }
    }
    cube.applyEdits(edits);
    expect(cube.overrideFlags('ovr', root, allTime)).toBe(3);

    cube.applyEdits([{ measureId: 'ovr', row: 0, week: 0, value: null }]);
    expect(cube.overrideFlags('ovr', root, allTime)).toBe(1);
  });

  it('refuses an override measure whose baseline is not loaded', () => {
    const { source } = overrideCube(5, 'sum');
    expect(
      () =>
        new ScenarioCube(
          source.structure,
          [{ id: 'ovr', aggregation: { default: 'sum' }, overrideOf: 'missing' }],
          new Map([
            ['ovr', new Float64Array(source.structure.rowCount * source.structure.weekCount)],
          ]),
        ),
    ).toThrow(/overrides "missing"/);
  });

  for (const forceGeneralPath of [false, true]) {
    it(`aggregates the effective leaves for every homogeneous rule after any sequence of sets and clears (${forceGeneralPath ? 'general' : 'fast'} path)`, () => {
      fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 10_000 }),
          fc.constantFrom(...RULES),
          fc.array(
            fc.record({
              kind: fc.constantFrom('set', 'clear', 'baseline'),
              row: fc.nat(1000),
              week: fc.nat(1000),
              value: fc.integer({ min: 0, max: 500 }),
            }),
            { maxLength: 40 },
          ),
          (seed, rule, steps) => {
            const { cube, source, base } = overrideCube(seed, rule, forceGeneralPath);
            const { rowCount, weekCount } = cube.structure;
            const overrides = new Float64Array(base.length).fill(Number.NaN);
            const baseline = Float64Array.from(base);
            const random = prng(seed);
            for (const step of steps) {
              const row = step.row % rowCount;
              const week = step.week % weekCount;
              const at = row * weekCount + week;
              if (step.kind === 'set') {
                overrides[at] = step.value;
                cube.applyEdits([{ measureId: 'ovr', row, week, value: step.value }]);
              } else if (step.kind === 'clear') {
                overrides[at] = Number.NaN;
                cube.applyEdits([{ measureId: 'ovr', row, week, value: null }]);
              } else {
                baseline[at] = step.value;
                cube.applyEdits([{ measureId: 'base', row, week, value: step.value }]);
              }
              // Read an aggregate in between, so caches are populated and must be invalidated.
              cube.cellOverWeeks(
                'ovr',
                source.dimensions.map((d) => Math.floor(random() * d.size)),
                0,
                weekCount,
              );
            }
            const effective = baseline.map((value, at) =>
              (overrides[at] as number) === (overrides[at] as number)
                ? (overrides[at] as number)
                : value,
            );
            const expected = reference(source, rule, effective, forceGeneralPath);
            for (let probe = 0; probe < 12; probe += 1) {
              const tuple = source.dimensions.map((d) => Math.floor(random() * d.size));
              const lo = Math.floor(random() * weekCount);
              const hi = lo + 1 + Math.floor(random() * (weekCount - lo));
              expect(cube.cellOverWeeks('ovr', tuple, lo, hi)).toBe(
                expected.cellOverWeeks('eff', tuple, lo, hi),
              );
            }
          },
        ),
        { numRuns: 60 },
      );
    });
  }
});
