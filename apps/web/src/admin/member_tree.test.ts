import type { CompactMembers } from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import {
  buildMemberTree,
  flattenTree,
  isDescendant,
  membersPerLevel,
  membersSampleCsv,
  parentIds,
  pathOf,
  searchTree,
  validNewParents,
  visibleWindow,
} from './member_tree';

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

describe('flattenTree', () => {
  const tree = buildMemberTree(MEMBERS);

  it('hides the root and shows only the top level when nothing is expanded', () => {
    expect(flattenTree(tree, new Set()).map((row) => row.member.name)).toEqual([
      'Toys',
      'Tools',
      'Games',
    ]);
  });

  it('shows the children of expanded members with their depth', () => {
    const rows = flattenTree(tree, new Set(['2']));
    expect(rows.map((row) => [row.member.name, row.depth])).toEqual([
      ['Toys', 0],
      ['Tools', 0],
      ['Saw', 1],
      ['Hammer', 1],
      ['Games', 0],
    ]);
    expect(rows[1]).toMatchObject({ expanded: true, hasChildren: true });
    expect(rows[4]).toMatchObject({ expanded: false, hasChildren: false });
  });

  it('lists every parent for expand all', () => {
    expect([...parentIds(tree)].sort()).toEqual(['2', '3']);
  });

  it('returns nothing for an empty tree', () => {
    expect(
      flattenTree(
        buildMemberTree({
          ...MEMBERS,
          ids: [],
          codes: [],
          names: [],
          parentIndex: [],
          levelIndex: [],
          sortOrder: [],
          isLeaf: [],
          attributes: {},
        }),
        new Set(),
      ),
    ).toEqual([]);
  });
});

describe('re-parenting rules', () => {
  const tree = buildMemberTree(MEMBERS);

  it('offers only parents at the same level as the current parent', () => {
    expect(validNewParents(tree, '4').map((member) => member.name)).toEqual(['Games', 'Toys']);
    expect(validNewParents(tree, '6').map((member) => member.name)).toEqual(['Games', 'Tools']);
  });

  it('never offers the member or its descendants', () => {
    expect(validNewParents(tree, '2')).toEqual([]);
    expect(isDescendant(tree, '4', '2')).toBe(true);
    expect(isDescendant(tree, '2', '4')).toBe(false);
  });

  it('builds a breadcrumb path', () => {
    expect(pathOf(tree, '4')).toBe('All › Tools › Hammer');
  });
});

describe('visibleWindow', () => {
  it('renders the viewport plus overscan, clamped to the list', () => {
    expect(visibleWindow(0, 100, 10, 1000, 2)).toEqual({ start: 0, end: 12 });
    expect(visibleWindow(500, 100, 10, 1000, 2)).toEqual({ start: 48, end: 62 });
    expect(visibleWindow(9900, 100, 10, 1000, 2)).toEqual({ start: 988, end: 1000 });
  });
});

describe('membersPerLevel', () => {
  it('counts the members at each level, the root at index 0', () => {
    expect(membersPerLevel(buildMemberTree(MEMBERS), 2)).toEqual([1, 3, 3]);
  });

  it('has a zero for a level with no members yet', () => {
    expect(membersPerLevel(buildMemberTree(MEMBERS), 3)).toEqual([1, 3, 3, 0]);
  });
});

describe('searchTree', () => {
  const tree = buildMemberTree(MEMBERS);
  const shown = (search: string) =>
    searchTree(tree, search).map(
      (row) => `${row.depth}:${row.member.name}${row.expanded ? '+' : ''}`,
    );

  it('shows the matches with their ancestors open, in tree order', () => {
    expect(shown('a')).toEqual(['0:Toys+', '1:Ball', '0:Tools+', '1:Saw', '1:Hammer', '0:Games']);
  });

  it('matches codes as well as names, ignoring case', () => {
    expect(shown('ham')).toEqual(['0:Tools+', '1:Hammer']);
    expect(shown('BALL')).toEqual(['0:Toys+', '1:Ball']);
  });

  it('keeps a matching parent closed when none of its children match', () => {
    expect(shown('tools')).toEqual(['0:Tools']);
  });

  it('finds nothing for no match, a blank search or the root', () => {
    expect(shown('zzz')).toEqual([]);
    expect(shown('  ')).toEqual([]);
    expect(shown('all')).toEqual(['0:Toys+', '1:Ball']);
  });
});

describe('membersSampleCsv', () => {
  it('writes the import header and one member per level under the previous one', () => {
    expect(
      membersSampleCsv({ code: 'PRODUCT', levels: [{ name: 'Category' }, { name: 'Item, size' }] }),
    ).toBe(
      [
        'dimension_code,code,name,parent_code,depth,sort_order,attributes',
        'PRODUCT,EXAMPLE_1,Example Category,,0,1,',
        'PRODUCT,EXAMPLE_2,"Example Item, size",EXAMPLE_1,1,1,"{""colour"":""grey""}"',
        '',
      ].join('\n'),
    );
  });
});
