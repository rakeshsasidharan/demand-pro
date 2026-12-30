import { describe, expect, it } from 'vitest';
import { AttributeScenarioCube } from './attribute_cube';
import { InvalidPathError } from './structure';
import { bruteForceRows, cubeFixture, cubeFrom, prng, randomPath } from './test_support';

describe('AttributeCubeStructure', () => {
  const fixture = cubeFixture();

  it('lays out the intersections sorted by main item positions with a posting per value', () => {
    const { structure } = fixture;
    expect(structure.rowCount).toBe(48);
    expect(structure.stride).toBe(2);
    for (let row = 1; row < structure.rowCount; row += 1) {
      const a = [
        structure.positions[(row - 1) * 2],
        structure.positions[(row - 1) * 2 + 1],
      ] as number[];
      const b = [structure.positions[row * 2], structure.positions[row * 2 + 1]] as number[];
      expect(a[0]! < b[0]! || (a[0] === b[0] && a[1]! < b[1]!)).toBe(true);
    }
    // Every row is in exactly one posting per attribute.
    for (const attribute of fixture.attributes) {
      const seen = new Int32Array(structure.rowCount);
      attribute.valueIds.forEach((valueId) => {
        const steps = structure.resolvePath([{ attributeId: attribute.attributeId, valueId }]);
        for (const row of structure.posting(steps[0]!)) {
          seen[row] = (seen[row] ?? 0) + 1;
        }
      });
      expect([...seen].every((count) => count === 1)).toBe(true);
    }
  });

  it('puts the weeks of a period in a contiguous range', () => {
    const { structure } = fixture;
    expect(structure.weekCount).toBeGreaterThan(50);
    const ranges = [...structure.periodWeeks.values()];
    expect(ranges.every(([lo, hi]) => lo <= hi && hi <= structure.weekCount)).toBe(true);
    const year = fixture.document.dimensions.find((d) => d.kind === 'time');
    if (year?.kind !== 'time') throw new Error('no time');
    const [lo, hi] = structure.periodWeeks.get(year.members.ids[0] as string) as [number, number];
    expect(hi - lo).toBeGreaterThanOrEqual(52);
  });

  it('rejects paths that name nothing the model has (invalid_path)', () => {
    const [first] = fixture.attributes;
    expect(() => fixture.cube.resolveScope([{ attributeId: 'nope', valueId: '1' }])).toThrow(
      InvalidPathError,
    );
    expect(() =>
      fixture.cube.resolveScope([{ attributeId: first!.attributeId, valueId: 'nope' }]),
    ).toThrow(/is not a/);
    expect(() =>
      fixture.cube.resolveScope([
        { attributeId: first!.attributeId, valueId: first!.valueIds[0]! },
        { attributeId: first!.attributeId, valueId: first!.valueIds[1]! },
      ]),
    ).toThrow(/appears twice/);
  });

  it('ignores steps on dimensions the cube lacks (D15) but still checks them', () => {
    const document = structuredClone(fixture.document) as typeof fixture.document;
    const location = document.dimensions.find(
      (d) => d.kind === 'standard' && d.code === 'LOCATION',
    );
    if (location?.kind !== 'standard') throw new Error('no location');
    const cube = document.cubes[0]!;
    const locationAt = cube.dimensionIds.indexOf(location.id);
    cube.dimensionIds.splice(locationAt, 1);
    cube.intersections.members.splice(locationAt, 1);
    // Keep one intersection per product.
    const keep = cube.intersections.members[0]!.map((id, at, all) => all.indexOf(id) === at);
    cube.intersections.ids = cube.intersections.ids.filter((_, at) => keep[at]);
    cube.intersections.members = cube.intersections.members.map((column) =>
      column.filter((_, at) => keep[at]),
    );
    const only = cubeFrom(document);
    const region = location.attributes[0]!;
    const all = only.cube.resolveScope([]).rows.length;
    const scoped = only.cube.resolveScope([
      { attributeId: region.id, valueId: region.values.ids[0]! },
    ]);
    expect(scoped.steps).toEqual([]);
    expect(scoped.rows.length).toBe(all);
    expect(() => only.cube.resolveScope([{ attributeId: region.id, valueId: 'nope' }])).toThrow(
      InvalidPathError,
    );
  });
});

describe('scope resolution', () => {
  it('equals a brute-force filter for random paths in any step order (property)', () => {
    const fixture = cubeFixture({ products: 30, locations: 6, seed: 3 });
    const random = prng(11);
    for (let run = 0; run < 400; run += 1) {
      const path = randomPath(fixture, random, 6);
      const scope = fixture.cube.resolveScope(path);
      expect([...scope.rows]).toEqual(bruteForceRows(fixture.structure, scope.steps));
      // The order of a path never matters, and a second call comes from the cache.
      const reversed = fixture.cube.resolveScope([...path].reverse());
      expect(reversed.rows).toBe(scope.rows);
    }
  });

  it('gives the same cell for Family › Vendor and Vendor › Family', () => {
    const fixture = cubeFixture();
    const [category, , group] =
      fixture.document.dimensions[0]!.kind === 'standard'
        ? (
            fixture.document.dimensions[0] as {
              attributes: { id: string; values: { ids: string[] } }[];
            }
          ).attributes
        : [];
    const path = [
      { attributeId: category!.id, valueId: category!.values.ids[0]! },
      { attributeId: group!.id, valueId: group!.values.ids[0]! },
    ];
    const forward = fixture.cube.cell('units', path, [...fixture.structure.periodWeeks.keys()][0]!);
    const backward = fixture.cube.cell(
      'units',
      [...path].reverse(),
      [...fixture.structure.periodWeeks.keys()][0]!,
    );
    expect(forward).toBe(backward);
  });
});

describe('aggregation', () => {
  it('gives the same answers on the fast path and the general path (property)', () => {
    const fast = cubeFixture({ seed: 5 });
    const slow = cubeFrom(fast.document, { seed: 5, cubeOptions: { forceGeneralPath: true } });
    const random = prng(5);
    const periods = [...fast.structure.periodWeeks.keys()];
    for (let run = 0; run < 60; run += 1) {
      const path = randomPath(fast, random, 3);
      const period = periods[Math.floor(random() * periods.length)] as string;
      for (const measure of ['units', 'price']) {
        const a = fast.cube.cell(measure, path, period);
        const b = slow.cube.cell(measure, path, period);
        if (a === null || b === null) {
          expect(a).toBe(b);
        } else {
          expect(a).toBeCloseTo(b, 6);
        }
      }
    }
  });

  it('sums the rows of the scope over the weeks of a period', () => {
    const fixture = cubeFixture({ seed: 9 });
    const attribute = fixture.attributes[1]!;
    const path = [{ attributeId: attribute.attributeId, valueId: attribute.valueIds[0]! }];
    const scope = fixture.cube.resolveScope(path);
    const period = [...fixture.structure.periodWeeks.entries()].find(
      ([, [lo, hi]]) => hi - lo >= 52,
    )!;
    let expected = 0;
    for (const row of scope.rows) {
      for (let week = period[1][0]; week < period[1][1]; week += 1) {
        const value = fixture.values.get('units')![row * fixture.structure.weekCount + week]!;
        expected += Number.isNaN(value) ? 0 : value;
      }
    }
    expect(fixture.cube.cell('units', path, period[0])).toBe(expected);
  });
});

describe('cache invalidation', () => {
  it('never keeps an entry that an edit made stale, and keeps entries that cannot overlap (property)', () => {
    const fixture = cubeFixture({ products: 24, locations: 6, seed: 2 });
    const random = prng(21);
    const periods = [...fixture.structure.periodWeeks.keys()];
    let kept = 0;
    for (let run = 0; run < 60; run += 1) {
      // Warm the cache with a few cells and vectors.
      const warm = Array.from({ length: 6 }, () => randomPath(fixture, random, 3));
      for (const path of warm) {
        fixture.cube.cell('units', path, periods[0]!);
        fixture.cube.weeklyVector('price', fixture.cube.resolveScope(path));
      }
      const before = fixture.cube.cachedAggregates;
      // Edit a few rows under a random scope, the way a spread would.
      const editPath = randomPath(fixture, random, 3);
      const scope = fixture.cube.resolveScope(editPath);
      const rows = [...scope.rows].slice(0, 5);
      fixture.cube.applyChanges(
        rows.map((row) => ({
          measureId: 'units',
          row,
          week: Math.floor(random() * 50),
          value: Math.round(random() * 50),
        })),
        scope.steps,
      );
      kept += fixture.cube.cachedAggregates > 0 && before > 0 ? 1 : 0;
      // Every answer equals one from a cube that never cached anything.
      const fresh = new AttributeScenarioCube(fixture.structure, fixture.measures, fixture.values, {
        valueCacheSize: 1,
        scopeCacheSize: 1,
      });
      for (const path of [...warm, editPath]) {
        for (const measure of ['units', 'price']) {
          const a = fixture.cube.cell(measure, path, periods[0]!);
          const b = fresh.cell(measure, path, periods[0]!);
          if (a === null || b === null) {
            expect(a).toBe(b);
          } else {
            expect(a).toBeCloseTo(b, 6);
          }
        }
        expect([...fixture.cube.weeklyVector('units', fixture.cube.resolveScope(path))]).toEqual([
          ...fresh.weeklyVector('units', fresh.resolveScope(path)),
        ]);
      }
    }
    expect(kept).toBeGreaterThan(0);
  });

  it('says two paths cannot overlap only when no row is in both (property)', () => {
    const fixture = cubeFixture({ products: 30, locations: 6, seed: 4 });
    const random = prng(8);
    let disjoint = 0;
    for (let run = 0; run < 400; run += 1) {
      const a = fixture.cube.resolveScope(randomPath(fixture, random, 3));
      const b = fixture.cube.resolveScope(randomPath(fixture, random, 3));
      const common = [...a.rows].filter((row) => b.rows.includes(row));
      if (!fixture.cube.mayOverlap(a.steps, b.steps)) {
        expect(common).toEqual([]);
        disjoint += 1;
      }
    }
    expect(disjoint).toBeGreaterThan(10);
  });

  it('knows a main item and a value of another attribute of its dimension may not overlap', () => {
    const fixture = cubeFixture();
    const dimension = fixture.document.dimensions[0]!;
    if (dimension.kind !== 'standard') throw new Error('x');
    const attribute = dimension.attributes[0]!;
    const item = fixture.structure.mainItemIds[0]![0]!;
    const own = attribute.values.ids[fixture.structure.valuePosition(attribute.id, 0)]!;
    const other = attribute.values.ids.find((id) => id !== own)!;
    const mainStep = fixture.cube.resolveScope([
      { attributeId: dimension.mainItem.attributeId, valueId: item },
    ]).steps;
    const ownStep = fixture.cube.resolveScope([{ attributeId: attribute.id, valueId: own }]).steps;
    const otherStep = fixture.cube.resolveScope([
      { attributeId: attribute.id, valueId: other },
    ]).steps;
    expect(fixture.cube.mayOverlap(mainStep, ownStep)).toBe(true);
    expect(fixture.cube.mayOverlap(mainStep, otherStep)).toBe(false);
  });
});
