import { encodeIntersections } from '@demandpro/domain';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  buildDimensionIndex,
  buildIntersectionIndex,
  decodeCubeIntersections,
  type CubeIntersections,
  type DimensionIndex,
} from './index';
import { compactTree, flatTree, LOCATION_TREE, PRODUCT_TREE } from './fixtures';

const product = buildDimensionIndex(compactTree(PRODUCT_TREE)); // leaves: a b c acc → 0..3
const location = buildDimensionIndex(compactTree(LOCATION_TREE)); // leaves: x y z → 0..2
const customer = buildDimensionIndex(
  compactTree([
    ['all', undefined, 0],
    ['retail', 'all', 1],
    ['r1', 'retail', 1],
    ['r2', 'retail', 2],
    ['web', 'all', 2],
    ['w1', 'web', 1],
  ]),
); // leaves: r1 r2 w1 → 0..2

const dimensions = new Map<string, DimensionIndex>([
  ['product', product],
  ['location', location],
  ['customer', customer],
]);

const m = (dimension: DimensionIndex, id: string) => dimension.idToIndex.get(id) as number;

const demand: CubeIntersections = {
  cubeId: 'demand',
  dimensionIds: ['product', 'location'],
  // a@x a@y b@x c@z acc@z
  positions: Int32Array.from([0, 0, 0, 1, 1, 0, 2, 2, 3, 2]),
};

const pricing: CubeIntersections = {
  cubeId: 'pricing',
  dimensionIds: ['product'],
  positions: Int32Array.from([0, 1, 2, 3]),
};

const tuples = (positions: Int32Array, stride: number): number[][] =>
  Array.from({ length: positions.length / stride }, (_, i) =>
    Array.from(positions.subarray(i * stride, (i + 1) * stride)),
  );

describe('buildIntersectionIndex', () => {
  it('projects a cube onto the row dimensions in sorted order', () => {
    const index = buildIntersectionIndex({
      cubes: [demand],
      dimensions,
      rowDimensionIds: ['product', 'location'],
    });
    expect(index.count).toBe(5);
    expect(tuples(index.tuples, 2)).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [2, 2],
      [3, 2],
    ]);
  });

  it('follows the worksheet row order, not the cube column order', () => {
    const index = buildIntersectionIndex({
      cubes: [demand],
      dimensions,
      rowDimensionIds: ['location', 'product'],
    });
    expect(tuples(index.tuples, 2)).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [2, 2],
      [2, 3],
    ]);
  });

  it('projects away cube dimensions that are not row dimensions and dedupes', () => {
    const cube: CubeIntersections = {
      cubeId: 'c',
      dimensionIds: ['product', 'location', 'customer'],
      positions: Int32Array.from([0, 0, 0, 0, 0, 1, 0, 0, 2, 1, 1, 0]),
    };
    const index = buildIntersectionIndex({
      cubes: [cube],
      dimensions,
      rowDimensionIds: ['product'],
    });
    expect(tuples(index.tuples, 1)).toEqual([[0], [1]]);
  });

  it('unions combinations across cubes', () => {
    const other: CubeIntersections = {
      cubeId: 'forecast',
      dimensionIds: ['product', 'location'],
      positions: Int32Array.from([0, 0, 1, 2]), // a@x (duplicate), b@z (new)
    };
    const index = buildIntersectionIndex({
      cubes: [demand, other],
      dimensions,
      rowDimensionIds: ['product', 'location'],
    });
    expect(index.count).toBe(6);
    expect(index.hasPath([m(product, 'b'), m(location, 'z')])).toBe(true);
  });

  it('filters by slicer members and ignores slicers on dimensions a cube lacks', () => {
    const cube: CubeIntersections = {
      cubeId: 'c',
      dimensionIds: ['product', 'customer'],
      positions: Int32Array.from([0, 0, 1, 1, 2, 2, 3, 0]), // a/r1 b/r2 c/w1 acc/r1
    };
    const sliced = buildIntersectionIndex({
      cubes: [cube],
      dimensions,
      rowDimensionIds: ['product'],
      slicers: { customer: 'retail' },
    });
    expect(tuples(sliced.tuples, 1)).toEqual([[0], [1], [3]]);

    const lacking = buildIntersectionIndex({
      cubes: [demand],
      dimensions,
      rowDimensionIds: ['product'],
      slicers: { customer: 'web' },
    });
    expect(lacking.count).toBe(4);
  });

  it('contributes nothing from cubes that lack a row dimension', () => {
    const index = buildIntersectionIndex({
      cubes: [demand, pricing],
      dimensions,
      rowDimensionIds: ['product', 'location'],
    });
    expect(index.count).toBe(5);
    const onlyPricing = buildIntersectionIndex({
      cubes: [pricing],
      dimensions,
      rowDimensionIds: ['product', 'location'],
    });
    expect(onlyPricing.count).toBe(0);
    expect(onlyPricing.hasPath([])).toBe(false);
  });

  it('answers which members of the next dimension co-occur with a path', () => {
    const index = buildIntersectionIndex({
      cubes: [demand],
      dimensions,
      rowDimensionIds: ['product', 'location'],
    });
    const next = (id: string) => Array.from(index.nextLeafPositions([m(product, id)]));
    expect(next('a')).toEqual([0, 1]);
    expect(next('b')).toEqual([0]);
    expect(next('laptops')).toEqual([0, 1]);
    expect(next('desktops')).toEqual([2]);
    expect(next('all')).toEqual([0, 1, 2]);
    expect(Array.from(index.nextLeafPositions([]))).toEqual([0, 1, 2, 3]);
  });

  it('checks paths at any level and only reaches existing combinations', () => {
    const index = buildIntersectionIndex({
      cubes: [demand],
      dimensions,
      rowDimensionIds: ['product', 'location'],
    });
    expect(index.hasPath([m(product, 'laptops'), m(location, 'west')])).toBe(true);
    expect(index.hasPath([m(product, 'desktops'), m(location, 'west')])).toBe(false);
    expect(index.hasPath([m(product, 'b'), m(location, 'y')])).toBe(false);
    expect(index.hasPath([m(product, 'acc')])).toBe(true);
    expect(index.hasPath([])).toBe(true);
  });

  it('caches prefix lookups and returns stable results', () => {
    const index = buildIntersectionIndex({
      cubes: [demand],
      dimensions,
      rowDimensionIds: ['product', 'location'],
    });
    const first = index.nextLeafPositions([m(product, 'a')]);
    expect(index.nextLeafPositions([m(product, 'a')])).toBe(first);
  });

  it('works with three row dimensions', () => {
    const cube: CubeIntersections = {
      cubeId: 'c',
      dimensionIds: ['product', 'location', 'customer'],
      positions: Int32Array.from([0, 0, 0, 0, 1, 2, 1, 0, 1, 2, 2, 0]),
    };
    const index = buildIntersectionIndex({
      cubes: [cube],
      dimensions,
      rowDimensionIds: ['product', 'location', 'customer'],
    });
    expect(
      Array.from(index.nextLeafPositions([m(product, 'laptops'), m(location, 'west')])),
    ).toEqual([0, 1, 2]);
    expect(
      Array.from(index.nextLeafPositions([m(product, 'laptops'), m(location, 'east')])),
    ).toEqual([]);
    expect(Array.from(index.nextLeafPositions([m(product, 'c'), m(location, 'east')]))).toEqual([
      0,
    ]);
  });

  it('rejects invalid input', () => {
    const base = { cubes: [demand], dimensions, rowDimensionIds: ['product', 'location'] };
    expect(() => buildIntersectionIndex({ ...base, rowDimensionIds: [] })).toThrow(/at least one/);
    expect(() =>
      buildIntersectionIndex({ ...base, rowDimensionIds: ['product', 'product'] }),
    ).toThrow(/distinct/);
    expect(() => buildIntersectionIndex({ ...base, rowDimensionIds: ['nope'] })).toThrow(
      /unknown dimension/,
    );
    expect(() => buildIntersectionIndex({ ...base, slicers: { product: 'a' } })).toThrow(
      /both a row dimension and a slicer/,
    );
    expect(() => buildIntersectionIndex({ ...base, slicers: { customer: 'ghost' } })).toThrow(
      /not found/,
    );
    expect(() =>
      buildIntersectionIndex({
        ...base,
        cubes: [{ ...demand, positions: Int32Array.from([0, 9]) }],
      }),
    ).toThrow(/out of range/);
    expect(() =>
      buildIntersectionIndex({
        ...base,
        cubes: [{ ...demand, positions: Int32Array.from([0, 1, 2]) }],
      }),
    ).toThrow(/malformed/);
    const index = buildIntersectionIndex(base);
    expect(() => index.nextLeafPositions([0, 0])).toThrow(/shorter/);
    expect(() => index.hasPath([0, 0, 0])).toThrow(/more members/);
    expect(() => index.hasPath([99])).toThrow(/out of range/);
  });
});

describe('decodeCubeIntersections', () => {
  it('decodes the compact payload for a cube', () => {
    const payload = encodeIntersections(demand.positions, 2);
    const decoded = decodeCubeIntersections('demand', ['product', 'location'], payload);
    expect(Array.from(decoded.positions)).toEqual(Array.from(demand.positions));
    expect(decoded.cubeId).toBe('demand');
  });

  it('rejects a stride that does not match the cube dimensions', () => {
    const payload = encodeIntersections(demand.positions, 2);
    expect(() => decodeCubeIntersections('demand', ['product'], payload)).toThrow(/stride/);
  });
});

describe('intersection index against a brute-force oracle (property)', () => {
  function check(dims: DimensionIndex[], rows: number[][], prefixes: number[][]): void {
    const ids = dims.map((_, i) => `d${i}`);
    const map = new Map(dims.map((d, i) => [`d${i}`, d]));
    const cube: CubeIntersections = {
      cubeId: 'c',
      dimensionIds: ids,
      positions: Int32Array.from(rows.flat()),
    };
    const index = buildIntersectionIndex({ cubes: [cube], dimensions: map, rowDimensionIds: ids });
    const distinct = new Set(rows.map((r) => r.join(',')));
    expect(index.count).toBe(distinct.size);

    for (const prefix of prefixes) {
      const members = prefix.map((member, d) => member % (dims[d] as DimensionIndex).size);
      const matches = rows.filter((row) =>
        members.every((member, d) => {
          const dim = dims[d] as DimensionIndex;
          const position = row[d] as number;
          return (
            position >= (dim.leafLo[member] as number) && position < (dim.leafHi[member] as number)
          );
        }),
      );
      expect(index.hasPath(members)).toBe(matches.length > 0);
      if (members.length < dims.length) {
        const expected = [...new Set(matches.map((row) => row[members.length] as number))].sort(
          (a, b) => a - b,
        );
        expect(Array.from(index.nextLeafPositions(members))).toEqual(expected);
      }
    }
  }

  it('matches brute force for packed keys', () => {
    const dimsArbitrary = fc.constant<DimensionIndex[]>([product, location, customer]);
    fc.assert(
      fc.property(
        dimsArbitrary,
        fc.array(fc.tuple(fc.nat(3), fc.nat(2), fc.nat(2)), { maxLength: 40 }),
        fc.array(fc.array(fc.nat(10), { maxLength: 3 }), { maxLength: 12 }),
        (dims, rows, prefixes) => check(dims, rows, prefixes),
      ),
      { numRuns: 150 },
    );
  });

  it('matches brute force when the combination space is too large to pack', () => {
    // 8 dimensions of 300 leaves: 300^8 exceeds the safe integer range.
    const wide = buildDimensionIndex(compactTree(flatTree(300)));
    const dims = Array.from({ length: 8 }, () => wide);
    fc.assert(
      fc.property(
        fc.array(fc.array(fc.nat(299), { minLength: 8, maxLength: 8 }), { maxLength: 40 }),
        fc.array(fc.array(fc.nat(300), { maxLength: 7 }), { maxLength: 8 }),
        (rows, prefixes) => check(dims, rows, prefixes),
      ),
      { numRuns: 60 },
    );
  });
});
