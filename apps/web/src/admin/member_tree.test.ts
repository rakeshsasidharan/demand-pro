import type { CompactMembers } from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import { buildMemberTree, pathOf } from './member_tree';

// All(1) > Tools(2) > Hammer(4), Saw(5); All > Toys(3) > Ball(6); Games(7) under All is level 1 too.
const MEMBERS: CompactMembers = {
  ids: ['1', '2', '3', '4', '5', '6', '7'],
  codes: ['ALL', 'TOOLS', 'TOYS', 'HAM', 'SAW', 'BALL', 'GAMES'],
  names: ['All', 'Tools', 'Toys', 'Hammer', 'Saw', 'Ball', 'Games'],
  parentIndex: [-1, 0, 0, 1, 1, 2, 0],
  levelIndex: [0, 1, 1, 2, 2, 2, 1],
  sortOrder: [0, 20, 10, 2, 1, 1, 30],
  isLeaf: [false, false, false, true, true, true, true],
  attributes: { colour: ['', 'red', null, 'grey', 'grey', 'blue', ''] },
};

describe('buildMemberTree', () => {
  it('links children to parents and orders them by sort order', () => {
    const tree = buildMemberTree(MEMBERS);
    expect(tree.rootId).toBe('1');
    expect(tree.byId.get('1')?.childIds).toEqual(['3', '2', '7']);
    expect(tree.byId.get('2')?.childIds).toEqual(['5', '4']);
    expect(tree.byId.get('4')?.parentId).toBe('2');
  });

  it('keeps non-null attributes only', () => {
    const tree = buildMemberTree(MEMBERS);
    expect(tree.byId.get('3')?.attributes).toEqual({});
    expect(tree.byId.get('6')?.attributes).toEqual({ colour: 'blue' });
  });
});

describe('pathOf', () => {
  it('builds a breadcrumb path', () => {
    expect(pathOf(buildMemberTree(MEMBERS), '4')).toBe('All › Tools › Hammer');
  });
});
