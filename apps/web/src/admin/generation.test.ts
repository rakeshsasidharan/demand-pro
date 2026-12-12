import { MAX_GENERATED_INTERSECTIONS, type CompactMembers } from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import { leafCount, previewGeneration } from './generation';
import { buildMemberTree } from './member_tree';

// All(1) > Tools(2) > Hammer(4), Saw(5); All > Toys(3) > Ball(6)
const MEMBERS: CompactMembers = {
  ids: ['1', '2', '3', '4', '5', '6'],
  codes: ['ALL', 'TOOLS', 'TOYS', 'HAM', 'SAW', 'BALL'],
  names: ['All', 'Tools', 'Toys', 'Hammer', 'Saw', 'Ball'],
  parentIndex: [-1, 0, 0, 1, 1, 2],
  levelIndex: [0, 1, 1, 2, 2, 2],
  sortOrder: [0, 1, 2, 1, 2, 1],
  isLeaf: [false, false, false, true, true, true],
};
const tree = buildMemberTree(MEMBERS);

describe('leafCount', () => {
  it('counts a leaf as itself and a parent as its leaves', () => {
    expect(leafCount(tree, ['4'])).toBe(1);
    expect(leafCount(tree, ['2'])).toBe(2);
    expect(leafCount(tree, ['1'])).toBe(3);
  });

  it('does not double count overlapping selections', () => {
    expect(leafCount(tree, ['2', '4', '5'])).toBe(2);
    expect(leafCount(tree, ['1', '6'])).toBe(3);
  });

  it('ignores unknown ids and counts nothing for an empty selection', () => {
    expect(leafCount(tree, ['99'])).toBe(0);
    expect(leafCount(tree, [])).toBe(0);
  });
});

describe('previewGeneration', () => {
  it('multiplies the leaves of every dimension', () => {
    expect(previewGeneration([tree, tree], [['2'], ['1']])).toEqual({
      perDimension: [2, 3],
      combinations: 6,
      tooMany: false,
    });
  });

  it('is zero when any dimension has nothing selected', () => {
    expect(previewGeneration([tree, tree], [['2'], []]).combinations).toBe(0);
  });

  it('flags a selection above the server limit', () => {
    const count = 1100;
    const ids = ['1', ...Array.from({ length: count }, (_, i) => String(i + 2))];
    const big = buildMemberTree({
      ids,
      codes: ids,
      names: ids,
      parentIndex: ids.map((_, i) => (i === 0 ? -1 : 0)),
      levelIndex: ids.map((_, i) => (i === 0 ? 0 : 1)),
      sortOrder: ids.map((_, i) => i),
      isLeaf: ids.map((_, i) => i > 0),
    });
    const preview = previewGeneration([big, big], [['1'], ['1']]);
    expect(preview.combinations).toBe(count * count);
    expect(preview.combinations).toBeGreaterThan(MAX_GENERATED_INTERSECTIONS);
    expect(preview.tooMany).toBe(true);
  });
});
