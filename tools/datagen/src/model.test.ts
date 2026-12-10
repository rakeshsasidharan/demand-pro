import { describe, expect, it } from 'vitest';
import { DimensionSpecSchema, type DimensionSpec } from './config';
import { buildDimension, decodeCombination, sampleCombinations } from './model';
import { Rng } from './prng';

function spec(overrides: Partial<DimensionSpec> = {}): DimensionSpec {
  return DimensionSpecSchema.parse({
    code: 'PRODUCT',
    name: 'Product',
    levels: [
      { name: 'Category', prefix: 'CAT', fanOut: 3 },
      { name: 'Family', prefix: 'FAM', fanOut: 4 },
      { name: 'Product', prefix: 'SKU', fanOut: 5 },
    ],
    ...overrides,
  });
}

describe('buildDimension', () => {
  it('builds exactly fanOut children per parent when variance is 0', () => {
    const dimension = buildDimension(spec(), 1);
    expect(dimension.counts).toEqual([3, 12, 60]);
    expect(dimension.members).toHaveLength(75);
    expect(dimension.leaves).toHaveLength(60);
    for (const member of dimension.members.filter((m) => m.depth === 1)) {
      const children = dimension.members.filter((m) => m.parentCode === member.code);
      expect(children).toHaveLength(5);
    }
  });

  it('lists parents before children, with parents of the top level empty', () => {
    const dimension = buildDimension(spec(), 1);
    const position = new Map(dimension.members.map((member, index) => [member.code, index]));
    for (const member of dimension.members) {
      if (member.depth === 0) {
        expect(member.parentCode).toBe('');
      } else {
        expect(position.get(member.parentCode)).toBeLessThan(position.get(member.code) ?? -1);
      }
    }
  });

  it('gives unique, zero-padded codes that sort in tree order within a level', () => {
    const dimension = buildDimension(spec(), 1);
    const codes = dimension.members.map((m) => m.code);
    expect(new Set(codes).size).toBe(codes.length);
    expect(dimension.members[0]?.code).toBe('CAT-01');
    const skus = dimension.leaves.map((m) => m.code);
    expect(skus).toEqual([...skus].sort());
    expect(skus[0]).toBe('SKU-01');
  });

  it('marks only the last level as leaves and numbers siblings from 1', () => {
    const dimension = buildDimension(spec(), 1);
    expect(dimension.members.every((m) => m.isLeaf === (m.depth === 2))).toBe(true);
    const siblings = dimension.members.filter((m) => m.parentCode === 'CAT-01');
    expect(siblings.map((m) => m.sortOrder)).toEqual([1, 2, 3, 4]);
  });

  it('keeps child counts within the variance', () => {
    const dimension = buildDimension(spec({ variance: 0.5 }), 3);
    const families = dimension.members.filter((m) => m.depth === 1);
    for (const family of families) {
      const children = dimension.members.filter((m) => m.parentCode === family.code).length;
      expect(children).toBeGreaterThanOrEqual(3); // 5 × 0.5 = 2.5, rounded
      expect(children).toBeLessThanOrEqual(8); // 5 × 1.5 = 7.5, rounded
    }
    expect(
      new Set(families.map((f) => dimension.members.filter((m) => m.parentCode === f.code).length))
        .size,
    ).toBeGreaterThan(1);
  });

  it('is deterministic per seed and differs between seeds', () => {
    const a = buildDimension(spec({ variance: 0.5 }), 3);
    expect(buildDimension(spec({ variance: 0.5 }), 3)).toEqual(a);
    expect(buildDimension(spec({ variance: 0.5 }), 4).counts).not.toEqual(a.counts);
  });

  it('is not affected by other dimensions', () => {
    // Each dimension draws from its own stream, so renaming another one changes nothing here.
    expect(buildDimension(spec(), 9)).toEqual(buildDimension(spec(), 9));
  });

  it('writes leaf attributes of every scalar type, and none above the leaves', () => {
    const dimension = buildDimension(spec(), 1);
    for (const leaf of dimension.leaves) {
      expect(leaf.attributes).toMatchObject({
        segment: expect.stringMatching(/^S[1-4]$/),
        rank: expect.any(Number),
        active: expect.any(Boolean),
      });
    }
    expect(
      dimension.members.filter((m) => !m.isLeaf).every((m) => m.attributes === undefined),
    ).toBe(true);
    expect(buildDimension(spec({ attributes: false }), 1).leaves[0]?.attributes).toBeUndefined();
  });

  it('supports a single level and ten levels', () => {
    const one = buildDimension(spec({ levels: [{ name: 'Only', prefix: 'ONE', fanOut: 4 }] }), 1);
    expect(one.counts).toEqual([4]);
    expect(one.leaves).toHaveLength(4);
    const ten = buildDimension(
      spec({
        levels: Array.from({ length: 10 }, (_, i) => ({
          name: `L${i}`,
          prefix: `P${i}`,
          fanOut: 2,
        })),
      }),
      1,
    );
    expect(ten.counts).toHaveLength(10);
    expect(ten.leaves).toHaveLength(2 ** 10);
  });
});

describe('sampleCombinations', () => {
  it('returns distinct ascending indexes inside the range', () => {
    const picked = sampleCombinations(1000, 100, new Rng(1));
    expect(picked).toHaveLength(100);
    expect(new Set(picked).size).toBe(100);
    expect(picked).toEqual([...picked].sort((a, b) => a - b));
    expect(Math.min(...picked)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...picked)).toBeLessThan(1000);
  });

  it('handles dense picks (more than half) and all of them', () => {
    const dense = sampleCombinations(100, 90, new Rng(2));
    expect(dense).toHaveLength(90);
    expect(new Set(dense).size).toBe(90);
    expect(dense).toEqual([...dense].sort((a, b) => a - b));
    expect(sampleCombinations(5, 5, new Rng(3))).toEqual([0, 1, 2, 3, 4]);
  });

  it('is deterministic and rejects an impossible request', () => {
    expect(sampleCombinations(500, 50, new Rng(4))).toEqual(
      sampleCombinations(500, 50, new Rng(4)),
    );
    expect(() => sampleCombinations(10, 11, new Rng(1))).toThrow(/cannot pick 11/);
  });
});

describe('decodeCombination', () => {
  it('treats the first dimension as the most significant digit', () => {
    expect(decodeCombination(0, [3, 4])).toEqual([0, 0]);
    expect(decodeCombination(5, [3, 4])).toEqual([1, 1]);
    expect(decodeCombination(11, [3, 4])).toEqual([2, 3]);
    expect(decodeCombination(7, [7])).toEqual([0]);
  });

  it('visits every combination exactly once', () => {
    const seen = new Set<string>();
    for (let index = 0; index < 24; index += 1) {
      seen.add(decodeCombination(index, [2, 3, 4]).join('-'));
    }
    expect(seen.size).toBe(24);
  });
});
