import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildDimensionIndex } from './index';
import { compactTree, PRODUCT_TREE, type TreeSpec } from './fixtures';

const product = buildDimensionIndex(compactTree(PRODUCT_TREE));
const idx = (id: string) => product.idToIndex.get(id) as number;
const idsOf = (indexes: ArrayLike<number>) => Array.from(indexes, (i) => product.ids[i]);

describe('buildDimensionIndex', () => {
  it('maps ids to payload positions', () => {
    expect(product.size).toBe(7);
    expect(product.idToIndex.get('all')).toBe(0);
    expect(product.idToIndex.get('acc')).toBe(6);
    expect(product.idToIndex.has('nope')).toBe(false);
  });

  it('sorts siblings by sortOrder regardless of payload order', () => {
    expect(idsOf(product.roots)).toEqual(['all']);
    expect(idsOf(product.children[idx('all')] as Int32Array)).toEqual([
      'laptops',
      'desktops',
      'acc',
    ]);
    expect(idsOf(product.children[idx('laptops')] as Int32Array)).toEqual(['a', 'b']);
    expect(idsOf(product.dfsOrder)).toEqual(['all', 'laptops', 'a', 'b', 'desktops', 'c', 'acc']);
  });

  it('breaks sortOrder ties by name, then payload position', () => {
    const index = buildDimensionIndex(
      compactTree([
        ['r', undefined, 0],
        ['z', 'r', 1, 'Zed'],
        ['a', 'r', 1, 'Alpha'],
        ['b1', 'r', 1, 'Beta'],
        ['b2', 'r', 1, 'Beta'],
      ]),
    );
    expect(Array.from(index.children[0] as Int32Array, (i) => index.ids[i])).toEqual([
      'a',
      'b1',
      'b2',
      'z',
    ]);
  });

  it('records depth and ancestors, including for ragged leaves', () => {
    expect(product.maxDepth).toBe(2);
    expect(buildDimensionIndex(compactTree([])).maxDepth).toBe(-1);
    expect(product.depth[idx('all')]).toBe(0);
    expect(product.depth[idx('a')]).toBe(2);
    expect(product.depth[idx('acc')]).toBe(1);
    expect(idsOf(product.ancestorsOf(idx('a')))).toEqual(['all', 'laptops']);
    expect(product.ancestorsOf(idx('all'))).toEqual([]);
    expect(product.parent[idx('all')]).toBe(-1);
    expect(product.parent[idx('b')]).toBe(idx('laptops'));
  });

  it('numbers leaves in depth-first order and computes leaf ranges', () => {
    expect(product.leafCount).toBe(4);
    expect(idsOf(product.leafMembers)).toEqual(['a', 'b', 'c', 'acc']);
    const range = (id: string) => [product.leafLo[idx(id)], product.leafHi[idx(id)]];
    expect(range('all')).toEqual([0, 4]);
    expect(range('laptops')).toEqual([0, 2]);
    expect(range('desktops')).toEqual([2, 3]);
    expect(range('a')).toEqual([0, 1]);
    expect(range('acc')).toEqual([3, 4]);
  });

  it('flags leaves structurally, so shallow leaves count', () => {
    expect(Array.from(product.isLeaf)).toEqual([0, 0, 1, 0, 1, 1, 1]);
  });

  it('answers ancestry queries', () => {
    expect(product.isSelfOrAncestor(idx('all'), idx('a'))).toBe(true);
    expect(product.isSelfOrAncestor(idx('laptops'), idx('b'))).toBe(true);
    expect(product.isSelfOrAncestor(idx('a'), idx('a'))).toBe(true);
    expect(product.isSelfOrAncestor(idx('laptops'), idx('c'))).toBe(false);
    expect(product.isSelfOrAncestor(idx('a'), idx('laptops'))).toBe(false);
    expect(product.isSelfOrAncestor(idx('acc'), idx('desktops'))).toBe(false);
  });

  it('handles a single-member dimension', () => {
    const index = buildDimensionIndex(compactTree([['only', undefined, 0]]));
    expect(index.leafCount).toBe(1);
    expect([index.leafLo[0], index.leafHi[0]]).toEqual([0, 1]);
    expect(index.isLeaf[0]).toBe(1);
  });

  it('handles a single-level dimension (root plus leaves) and an empty one', () => {
    const flat = buildDimensionIndex(
      compactTree([
        ['r', undefined, 0],
        ['x', 'r', 2],
        ['y', 'r', 1],
      ]),
    );
    expect(Array.from(flat.leafMembers, (i) => flat.ids[i])).toEqual(['y', 'x']);
    const empty = buildDimensionIndex(compactTree([]));
    expect(empty.size).toBe(0);
    expect(empty.leafCount).toBe(0);
  });

  it('supports several roots', () => {
    const forest = buildDimensionIndex(
      compactTree([
        ['y2', undefined, 2],
        ['y1', undefined, 1],
        ['w1', 'y1', 1],
        ['w2', 'y2', 1],
      ]),
    );
    expect(Array.from(forest.dfsOrder, (i) => forest.ids[i])).toEqual(['y1', 'w1', 'y2', 'w2']);
    expect(forest.leafCount).toBe(2);
    expect(forest.depth[forest.idToIndex.get('w2') as number]).toBe(1);
  });

  it('does not mutate the input payload', () => {
    const payload = compactTree(PRODUCT_TREE);
    const copy = JSON.stringify(payload);
    buildDimensionIndex(payload);
    expect(JSON.stringify(payload)).toBe(copy);
  });

  it('rejects malformed payloads', () => {
    const payload = compactTree(PRODUCT_TREE);
    expect(() => buildDimensionIndex({ ...payload, names: ['x'] })).toThrow(/names/);
    expect(() => buildDimensionIndex({ ...payload, parentIndex: [-1, 99, 0, 0, 0, 0, 0] })).toThrow(
      /invalid parent/,
    );
    expect(() => buildDimensionIndex({ ...payload, parentIndex: [-1, 1, 0, 0, 0, 0, 0] })).toThrow(
      /invalid parent/,
    );
    expect(() =>
      buildDimensionIndex({ ...payload, ids: ['x', 'x', ...payload.ids.slice(2)] }),
    ).toThrow(/duplicate/);
  });

  it('rejects cycles and unreachable members', () => {
    const payload = compactTree([
      ['r', undefined, 0],
      ['a', 'r', 1],
      ['b', 'a', 1],
    ]);
    expect(() => buildDimensionIndex({ ...payload, parentIndex: [-1, 2, 1] })).toThrow(/cycle/);
  });

  it('handles a very deep chain without recursion limits', () => {
    const spec: TreeSpec = Array.from({ length: 20_000 }, (_, i) => [
      `n${i}`,
      i === 0 ? undefined : `n${i - 1}`,
      0,
    ]);
    const index = buildDimensionIndex(compactTree(spec));
    expect(index.leafCount).toBe(1);
    expect(index.depth[19_999]).toBe(19_999);
    expect(index.isSelfOrAncestor(0, 19_999)).toBe(true);
  });
});

describe('leaf ranges (property)', () => {
  const trees = fc
    .array(fc.tuple(fc.nat(1000), fc.integer({ min: 0, max: 5 }), fc.constantFrom('a', 'b', 'c')), {
      minLength: 1,
      maxLength: 60,
    })
    .chain((nodes) =>
      fc
        .shuffledSubarray(
          nodes.map((_, i) => i),
          { minLength: nodes.length },
        )
        .map((order) => ({ nodes, order })),
    );

  it('contains exactly the leaf descendants of each member', () => {
    fc.assert(
      fc.property(trees, ({ nodes, order }) => {
        // Node i's parent is a lower-numbered node, so the structure is a tree rooted at node 0.
        const spec: [string, string | undefined, number, string][] = nodes.map(
          ([seed, sort, name], i) => [`n${i}`, i === 0 ? undefined : `n${seed % i}`, sort, name],
        );
        const shuffled = order.map((i) => spec[i] as (typeof spec)[number]);
        const index = buildDimensionIndex(compactTree(shuffled));

        const parentOf = new Map(spec.map(([id, parent]) => [id, parent]));
        const descendantsOf = (member: string): string[] => {
          const out: string[] = [];
          for (const [id] of spec) {
            for (
              let cursor: string | undefined = id;
              cursor !== undefined;
              cursor = parentOf.get(cursor)
            ) {
              if (cursor === member) {
                out.push(id);
                break;
              }
            }
          }
          return out;
        };
        const hasChildren = new Set(spec.map(([, parent]) => parent));

        for (const [id] of spec) {
          const member = index.idToIndex.get(id) as number;
          const expected = descendantsOf(id)
            .filter((d) => !hasChildren.has(d))
            .sort();
          const actual = Array.from(
            index.leafMembers.subarray(index.leafLo[member], index.leafHi[member]),
            (i) => index.ids[i],
          ).sort();
          expect(actual).toEqual(expected);
        }
        // Leaf positions are a permutation and ranges nest.
        expect(index.leafCount).toBe(spec.filter(([id]) => !hasChildren.has(id)).length);
        for (let i = 0; i < index.size; i++) {
          const p = index.parent[i] as number;
          if (p !== -1) {
            expect(index.leafLo[i]).toBeGreaterThanOrEqual(index.leafLo[p] as number);
            expect(index.leafHi[i]).toBeLessThanOrEqual(index.leafHi[p] as number);
          }
        }
      }),
      { numRuns: 100 },
    );
  });
});
