import { describe, expect, it } from 'vitest';
import {
  buildDimensionIndex,
  buildIntersectionIndex,
  createExpansion,
  createRowProjector,
  expandAll,
  isFilterActive,
  projectRows,
  reveal,
  searchMembers,
  setGlobalDepth,
  toggle,
  type DimensionIndex,
  type NodePath,
  type ProjectedRow,
  type ProjectionMeasure,
  type RowProjectionInput,
} from './index';
import { compactTree, LOCATION_TREE, PRODUCT_TREE } from './fixtures';

type AxisExpansionInit = Record<string, number>;

const product = buildDimensionIndex(compactTree(PRODUCT_TREE));
const location = buildDimensionIndex(compactTree(LOCATION_TREE));
const dimensions = new Map<string, DimensionIndex>([
  ['product', product],
  ['location', location],
]);

// Leaf positions: product a0 b1 c2 acc3; location x0 y1 z2.
const demand = {
  cubeId: 'demand',
  dimensionIds: ['product', 'location'],
  positions: Int32Array.from([0, 0, 0, 1, 1, 0, 2, 2, 3, 2]), // a@x a@y b@x c@z acc@z
};

const measures: ProjectionMeasure[] = [
  { id: 'p50', displayOrder: 2, dimensionIds: ['product', 'location'] },
  { id: 'consensus', displayOrder: 1, dimensionIds: ['product', 'location'] },
];

function input(
  rowDimensionIds: string[],
  expansion = createExpansion(),
  extra: Partial<RowProjectionInput> = {},
): RowProjectionInput {
  return {
    dimensions,
    rowDimensionIds,
    intersections: buildIntersectionIndex({ cubes: [demand], dimensions, rowDimensionIds }),
    expansion,
    measures,
    ...extra,
  };
}

/** Compact one-line-per-row rendering, indented by dimension depth. */
function shape(rows: ProjectedRow[]): string[] {
  return rows.map((row) =>
    row.kind === 'member'
      ? `${row.dimensionId[0]}:${row.memberId}${row.expanded ? '-' : row.hasChildren ? '+' : ''}`
      : `  ${row.measureId}`,
  );
}

const memberNode = (dimensionId: string, memberId: string): NodePath[number] => {
  const index = dimensions.get(dimensionId) as DimensionIndex;
  return {
    dimensionId,
    memberId,
    depth: index.depth[index.idToIndex.get(memberId) as number] as number,
  };
};

describe('single row dimension (PS Scenario A and B)', () => {
  it('shows only the root with its measures at global depth 0', () => {
    const rows = projectRows(input(['product'], createExpansion({ product: 0 })));
    expect(shape(rows)).toEqual(['p:all+', '  consensus', '  p50']);
  });

  it('Scenario A: at Product Type depth each type shows one measure group', () => {
    const rows = projectRows(input(['product'], createExpansion({ product: 1 })));
    expect(shape(rows)).toEqual([
      'p:all-',
      'p:laptops+',
      '  consensus',
      '  p50',
      'p:desktops+',
      '  consensus',
      '  p50',
      'p:acc',
      '  consensus',
      '  p50',
    ]);
  });

  it('Scenario A step 4: expanding Laptops replaces its measures with Product A and B', () => {
    const state = toggle(
      createExpansion({ product: 1 }),
      [memberNode('product', 'all')].map(() => memberNode('product', 'laptops')),
    );
    expect(shape(projectRows(input(['product'], state)))).toEqual([
      'p:all-',
      'p:laptops-',
      'p:a',
      '  consensus',
      '  p50',
      'p:b',
      '  consensus',
      '  p50',
      'p:desktops+',
      '  consensus',
      '  p50',
      'p:acc',
      '  consensus',
      '  p50',
    ]);
  });

  it('Scenario B: mixed depths leave unrelated branches as they were', () => {
    const base = createExpansion({ product: 1 });
    const state = toggle(base, [memberNode('product', 'laptops')]);
    const rows = projectRows(input(['product'], state));
    const keys = shape(rows);
    expect(keys).toContain('p:desktops+'); // still collapsed
    expect(keys).toContain('p:a');
    expect(keys.indexOf('p:desktops+')).toBeGreaterThan(keys.indexOf('p:b'));
  });

  it('expanded nodes emit no measure rows', () => {
    const rows = projectRows(input(['product'], createExpansion({ product: 3 })));
    const allIndex = rows.findIndex((r) => r.kind === 'member' && r.memberId === 'all');
    expect(rows[allIndex + 1]).toMatchObject({ kind: 'member', memberId: 'laptops' });
    expect(rows.filter((r) => r.kind === 'measure')).toHaveLength(4 * 2); // a b c acc
  });

  it('describes member rows: depth, level name, flags and path', () => {
    const rows = projectRows(
      input(['product'], createExpansion({ product: 2 }), {
        levelNames: { product: ['Root', 'Type', 'Name'] },
      }),
    );
    const laptops = rows.find((r) => r.kind === 'member' && r.memberId === 'laptops');
    expect(laptops).toMatchObject({
      kind: 'member',
      key: 'product:laptops',
      depth: 1,
      levelName: 'Type',
      hasChildren: true,
      expanded: true,
      path: [{ dimensionId: 'product', memberId: 'laptops', depth: 1 }],
    });
    const leaf = rows.find((r) => r.kind === 'member' && r.memberId === 'a');
    expect(leaf).toMatchObject({ hasChildren: false, expanded: false, levelName: 'Name' });
    const noNames = projectRows(input(['product'], createExpansion({ product: 2 })));
    expect(noNames.find((r) => r.kind === 'member')).toMatchObject({ levelName: '' });
  });

  it('orders measure rows by displayOrder and gives them unique stable keys', () => {
    const rows = projectRows(input(['product'], createExpansion({ product: 0 })));
    const measureRows = rows.filter((r) => r.kind === 'measure');
    expect(measureRows.map((r) => r.measureId)).toEqual(['consensus', 'p50']);
    expect(measureRows.map((r) => r.key)).toEqual(['product:all#consensus', 'product:all#p50']);
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
  });

  it('returns nothing when no combinations exist', () => {
    const empty = buildIntersectionIndex({
      cubes: [{ ...demand, positions: new Int32Array(0) }],
      dimensions,
      rowDimensionIds: ['product'],
    });
    expect(projectRows(input(['product'], createExpansion(), { intersections: empty }))).toEqual(
      [],
    );
  });

  it('omits measure rows when no measures are configured', () => {
    const rows = projectRows(input(['product'], createExpansion({ product: 0 }), { measures: [] }));
    expect(shape(rows)).toEqual(['p:all+']);
  });
});

describe('nested row dimensions', () => {
  it('nests the second dimension under each terminal first-dimension node, restricted to co-occurring members', () => {
    const state = createExpansion({ product: 1, location: 3 });
    expect(shape(projectRows(input(['product', 'location'], state)))).toEqual([
      'p:all-',
      'p:laptops+',
      'l:all-',
      'l:west-',
      'l:x',
      '  consensus',
      '  p50',
      'l:y',
      '  consensus',
      '  p50',
      'p:desktops+',
      'l:all-',
      'l:east-',
      'l:z',
      '  consensus',
      '  p50',
      'p:acc',
      'l:all-',
      'l:east-',
      'l:z',
      '  consensus',
      '  p50',
    ]);
  });

  it('puts measures under the terminal node of the last dimension only', () => {
    const rows = projectRows(input(['product', 'location'], createExpansion({ product: 1 })));
    expect(shape(rows)).toEqual([
      'p:all-',
      'p:laptops+',
      'l:all+',
      '  consensus',
      '  p50',
      'p:desktops+',
      'l:all+',
      '  consensus',
      '  p50',
      'p:acc',
      'l:all+',
      '  consensus',
      '  p50',
    ]);
  });

  it('keys overrides by path: expanding a location under Laptops leaves Desktops alone', () => {
    const state = toggle(createExpansion({ product: 1 }), [
      memberNode('product', 'laptops'),
      memberNode('location', 'all'),
    ]);
    const rows = projectRows(input(['product', 'location'], state));
    const keys = shape(rows);
    expect(keys).toContain('l:all-');
    expect(keys.filter((k) => k === 'l:all+')).toHaveLength(2); // Desktops, Accessories
    const laptopsAll = rows.find((r) => r.key === 'product:laptops/location:all');
    expect(laptopsAll).toMatchObject({ expanded: true });
    // West is collapsed by default (depth 1 ≥ global depth 0) so it is a terminal with measures.
    expect(keys.slice(keys.indexOf('p:laptops+'), keys.indexOf('p:desktops+'))).toEqual([
      'p:laptops+',
      'l:all-',
      'l:west+',
      '  consensus',
      '  p50',
    ]);
  });

  it('only reaches existing combinations', () => {
    const rows = projectRows(
      input(['product', 'location'], expandAll(createExpansion(), dimensions)),
    );
    const paths = rows
      .filter((r) => r.kind === 'measure')
      .map((r) => r.path.map((n) => n.memberId).join('>'));
    expect([...new Set(paths)]).toEqual(['a>x', 'a>y', 'b>x', 'c>z', 'acc>z']);
  });

  it('gives nested rows keys that include the outer path', () => {
    const rows = projectRows(
      input(['product', 'location'], expandAll(createExpansion(), dimensions)),
    );
    const keys = rows.map((r) => r.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain('product:a/location:x');
    expect(keys).toContain('product:a/location:x#p50');
  });

  it('applies D4 precedence per dimension while projecting', () => {
    let state = toggle(createExpansion({ product: 1, location: 0 }), [
      memberNode('product', 'laptops'),
      memberNode('location', 'all'),
    ]);
    state = setGlobalDepth(state, 'location', 0); // clears the location override
    const keys = shape(projectRows(input(['product', 'location'], state)));
    expect(keys.filter((k) => k === 'l:all-')).toHaveLength(0);
  });
});

describe('D15 non-dimensioned measures', () => {
  const price: ProjectionMeasure = { id: 'price', displayOrder: 3, dimensionIds: ['product'] };
  const withPrice = { measures: [...measures, price] };

  it('flags measures that ignore a row dimension', () => {
    const rows = projectRows(
      input(['product', 'location'], createExpansion({ product: 0 }), withPrice),
    );
    const flagged = rows.filter((r) => r.kind === 'measure' && r.nonDimensioned);
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toMatchObject({ measureId: 'price', nonDimensioned: ['location'] });
    expect(rows.filter((r) => r.kind === 'measure').map((r) => r.measureId)).toEqual([
      'consensus',
      'p50',
      'price',
    ]);
  });

  it('skips them when the worksheet hides non-dimensioned measures', () => {
    const rows = projectRows(
      input(['product', 'location'], createExpansion({ product: 0 }), {
        ...withPrice,
        hideNonDimensionedMeasures: true,
      }),
    );
    expect(rows.filter((r) => r.kind === 'measure').map((r) => r.measureId)).toEqual([
      'consensus',
      'p50',
    ]);
  });

  it('does not flag a measure over every row dimension', () => {
    const rows = projectRows(input(['product', 'location'], createExpansion(), withPrice));
    expect(rows.filter((r) => r.kind === 'measure' && r.measureId === 'p50')[0]).not.toHaveProperty(
      'nonDimensioned',
    );
  });
});

describe('filtering (D6)', () => {
  const full = expandAll(createExpansion(), dimensions);

  it('keeps matches and their ancestors, and drops non-matching siblings', () => {
    const rows = projectRows(input(['product'], full, { filters: { product: { text: 'b' } } }));
    expect(shape(rows)).toEqual(['p:all-', 'p:laptops-', 'p:b', '  consensus', '  p50']);
  });

  it('keeps the whole subtree of a matched member', () => {
    const rows = projectRows(
      input(['product'], full, { filters: { product: { text: 'laptops' } } }),
    );
    expect(shape(rows)).toEqual([
      'p:all-',
      'p:laptops-',
      'p:a',
      '  consensus',
      '  p50',
      'p:b',
      '  consensus',
      '  p50',
    ]);
  });

  it('matches on code and is case-insensitive', () => {
    const rows = projectRows(input(['product'], full, { filters: { product: { text: 'DESK' } } }));
    expect(shape(rows)).toEqual(['p:all-', 'p:desktops-', 'p:c', '  consensus', '  p50']);
  });

  it('shows a collapsed ancestor when only a descendant matches', () => {
    const rows = projectRows(
      input(['product'], createExpansion({ product: 1 }), { filters: { product: { text: 'b' } } }),
    );
    expect(shape(rows)).toEqual(['p:all-', 'p:laptops+', '  consensus', '  p50']);
  });

  it('drops first-dimension nodes with no matching nested members', () => {
    const rows = projectRows(
      input(['product', 'location'], full, { filters: { location: { text: 'y' } } }),
    );
    expect(shape(rows)).toEqual([
      'p:all-',
      'p:laptops-',
      'p:a',
      'l:all-',
      'l:west-',
      'l:y',
      '  consensus',
      '  p50',
    ]);
  });

  it('filters by attribute and requires every condition', () => {
    const tagged = buildDimensionIndex(
      compactTree([
        ['r', undefined, 0],
        ['one', 'r', 1, 'One', { colour: 'red', size: 1 }],
        ['two', 'r', 2, 'Two', { colour: 'blue', size: 1 }],
        ['three', 'r', 3, 'Three', { colour: 'red', size: 2 }],
      ]),
    );
    const map = new Map([['t', tagged]]);
    const intersections = buildIntersectionIndex({
      cubes: [{ cubeId: 'c', dimensionIds: ['t'], positions: Int32Array.from([0, 1, 2]) }],
      dimensions: map,
      rowDimensionIds: ['t'],
    });
    const run = (filter: { text?: string; attributes?: Record<string, string | number> }) =>
      projectRows({
        dimensions: map,
        rowDimensionIds: ['t'],
        intersections,
        expansion: createExpansion({ t: 2 }),
        measures: [],
        filters: { t: filter },
      }).map((r) => r.kind === 'member' && r.memberId);
    expect(run({ attributes: { colour: 'red' } })).toEqual(['r', 'one', 'three']);
    expect(run({ attributes: { colour: 'red', size: 2 } })).toEqual(['r', 'three']);
    expect(run({ attributes: { colour: 'red' }, text: 'thr' })).toEqual(['r', 'three']);
    expect(run({ attributes: { colour: 'green' } })).toEqual([]);
  });

  it('treats an empty filter as no filter', () => {
    const unfiltered = projectRows(input(['product'], full));
    expect(projectRows(input(['product'], full, { filters: { product: { text: '  ' } } }))).toEqual(
      unfiltered,
    );
    expect(
      projectRows(input(['product'], full, { filters: { product: { memberIds: [] } } })),
    ).toEqual(unfiltered);
  });

  it('filters by level membership, keeping each chosen member with its subtree', () => {
    const members = (memberIds: string[]) =>
      shape(projectRows(input(['product'], full, { filters: { product: { memberIds } } })));
    expect(members(['laptops'])).toEqual([
      'p:all-',
      'p:laptops-',
      'p:a',
      '  consensus',
      '  p50',
      'p:b',
      '  consensus',
      '  p50',
    ]);
    // Members of different branches and levels combine as a union.
    expect(members(['a', 'desktops'])).toEqual([
      'p:all-',
      'p:laptops-',
      'p:a',
      '  consensus',
      '  p50',
      'p:desktops-',
      'p:c',
      '  consensus',
      '  p50',
    ]);
    // A member that is no longer in the dimension matches nothing.
    expect(members(['gone'])).toEqual([]);
  });

  it('combines level membership with text', () => {
    const rows = projectRows(
      input(['product'], full, { filters: { product: { memberIds: ['laptops'], text: 'b' } } }),
    );
    expect(shape(rows)).toEqual(['p:all-', 'p:laptops-', 'p:b', '  consensus', '  p50']);
  });
});

describe('isFilterActive', () => {
  it('is true only for a filter with a condition', () => {
    expect(isFilterActive(undefined)).toBe(false);
    expect(isFilterActive({})).toBe(false);
    expect(isFilterActive({ text: ' ' })).toBe(false);
    expect(isFilterActive({ attributes: {}, memberIds: [] })).toBe(false);
    expect(isFilterActive({ text: 'a' })).toBe(true);
    expect(isFilterActive({ attributes: { colour: null } })).toBe(true);
    expect(isFilterActive({ memberIds: ['a'] })).toBe(true);
  });
});

describe('sorting', () => {
  const full = createExpansion({ product: 3 });

  it('reorders siblings only, at every level', () => {
    const rows = projectRows(
      input(['product'], full, { sort: { product: { by: 'name', direction: 'asc' } } }),
    );
    const members = rows.filter((r) => r.kind === 'member').map((r) => r.memberId);
    expect(members).toEqual(['all', 'acc', 'desktops', 'c', 'laptops', 'a', 'b']);
  });

  it('sorts descending', () => {
    const rows = projectRows(
      input(['product'], full, { sort: { product: { by: 'name', direction: 'desc' } } }),
    );
    const members = rows.filter((r) => r.kind === 'member').map((r) => r.memberId);
    expect(members).toEqual(['all', 'laptops', 'b', 'a', 'desktops', 'c', 'acc']);
  });

  it('sorts by attribute with missing values last and is stable for ties', () => {
    const tagged = buildDimensionIndex(
      compactTree([
        ['r', undefined, 0],
        ['p', 'r', 1, 'P', { rank: 2 }],
        ['q', 'r', 2, 'Q'],
        ['s', 'r', 3, 'S', { rank: 1 }],
        ['t', 'r', 4, 'T', { rank: 2 }],
      ]),
    );
    const map = new Map([['t', tagged]]);
    const intersections = buildIntersectionIndex({
      cubes: [{ cubeId: 'c', dimensionIds: ['t'], positions: Int32Array.from([0, 1, 2, 3]) }],
      dimensions: map,
      rowDimensionIds: ['t'],
    });
    const run = (direction: 'asc' | 'desc') =>
      projectRows({
        dimensions: map,
        rowDimensionIds: ['t'],
        intersections,
        expansion: createExpansion({ t: 2 }),
        measures: [],
        sort: { t: { by: { attribute: 'rank' }, direction } },
      }).map((r) => r.kind === 'member' && r.memberId);
    expect(run('asc')).toEqual(['r', 's', 'p', 't', 'q']);
    expect(run('desc')).toEqual(['r', 'p', 't', 's', 'q']);
  });

  it('keeps nested dimensions independent', () => {
    const rows = projectRows(
      input(['product', 'location'], expandAll(createExpansion(), dimensions), {
        sort: { location: { by: 'name', direction: 'desc' } },
      }),
    );
    const laptopsLocations = rows
      .filter(
        (r) => r.kind === 'member' && r.dimensionId === 'location' && r.path[0]?.memberId === 'a',
      )
      .map((r) => r.kind === 'member' && r.memberId);
    expect(laptopsLocations).toEqual(['all', 'west', 'y', 'x']);
  });
});

describe('memoisation', () => {
  it('returns the same rows for identical inputs and recomputes when one changes', () => {
    const project = createRowProjector();
    const base = input(['product'], createExpansion({ product: 1 }));
    const first = project(base);
    expect(project({ ...base })).toBe(first);
    const changed = project({ ...base, expansion: createExpansion({ product: 2 }) });
    expect(changed).not.toBe(first);
    expect(project({ ...base, expansion: base.expansion })).not.toBe(changed);
  });
});

describe('createRowProjector: single-node toggle splicing (#52)', () => {
  const layouts: [string, AxisExpansionInit, Partial<RowProjectionInput>][] = [
    ['product depth 1, location collapsed', { product: 1, location: 0 }, {}],
    ['both dimensions fully expanded', { product: 9, location: 9 }, {}],
    ['product 2 and location 1', { product: 2, location: 1 }, {}],
    [
      'sorted descending by name',
      { product: 9, location: 9 },
      {
        sort: { product: { by: 'name', direction: 'desc' }, location: { by: 'name' } },
      },
    ],
    ['filtered by text', { product: 9, location: 9 }, { filters: { location: { text: 'x' } } }],
    [
      'non-dimensioned measures hidden',
      { product: 2, location: 1 },
      {
        measures: [...measures, { id: 'forecast', displayOrder: 3, dimensionIds: ['product'] }],
        hideNonDimensionedMeasures: true,
      },
    ],
  ];

  it.each(layouts)('matches a full projection for every toggle: %s', (_name, depths, extra) => {
    const base = input(['product', 'location'], createExpansion(depths), extra);
    const rows = projectRows(base);
    const toggled = rows.filter((row) => row.kind === 'member' && row.hasChildren);
    expect(toggled.length).toBeGreaterThan(0);
    for (const row of toggled) {
      const project = createRowProjector();
      const before = project(base);
      const next = { ...base, expansion: toggle(base.expansion, row.path) };
      const spliced = project(next);
      expect(spliced).toEqual(projectRows(next));
      expect(spliced).not.toBe(before);
      // Rows ahead of the toggled node are carried over, not rebuilt.
      const start = before.findIndex((candidate) => candidate.key === row.key);
      for (let i = 0; i < start; i++) expect(spliced[i]).toBe(before[i]);
      // Toggling back restores the original layout.
      expect(project({ ...next, expansion: base.expansion })).toEqual(rows);
    }
  });

  it('applies consecutive toggles on top of each other', () => {
    const project = createRowProjector();
    let current = input(['product', 'location'], createExpansion({ product: 1, location: 0 }));
    project(current);
    for (let step = 0; step < 6; step++) {
      const rows = projectRows(current);
      const candidates = rows.filter((row) => row.kind === 'member' && row.hasChildren);
      const pick = candidates[(step * 3) % candidates.length];
      if (!pick) throw new Error('expected a toggleable row');
      current = { ...current, expansion: toggle(current.expansion, pick.path) };
      expect(project(current)).toEqual(projectRows(current));
    }
  });

  it('falls back to a full projection when more than one node changed', () => {
    const project = createRowProjector();
    const base = input(['product', 'location'], createExpansion({ product: 1, location: 0 }));
    project(base);
    const rows = projectRows(base).filter((row) => row.kind === 'member' && row.hasChildren);
    let next = base.expansion;
    for (const row of rows.slice(0, 2)) next = toggle(next, row.path);
    const changed = { ...base, expansion: next };
    expect(project(changed)).toEqual(projectRows(changed));
  });

  it('falls back to a full projection when another input changed too', () => {
    const project = createRowProjector();
    const base = input(['product', 'location'], createExpansion({ product: 1, location: 0 }));
    project(base);
    const row = projectRows(base).find((r) => r.kind === 'member' && r.hasChildren);
    if (row?.kind !== 'member') throw new Error('expected a member row');
    const changed = {
      ...base,
      expansion: toggle(base.expansion, row.path),
      filters: { location: { text: 'x' } },
    };
    expect(project(changed)).toEqual(projectRows(changed));
  });

  it('falls back when a toggle hides the node entirely under a filter', () => {
    const base = input(['product'], createExpansion({ product: 0 }), {
      filters: { product: { text: 'acc' } },
    });
    const project = createRowProjector();
    project(base);
    const row = projectRows(base).find((r) => r.kind === 'member' && r.hasChildren);
    if (row?.kind !== 'member') throw new Error('expected a member row');
    const next = { ...base, expansion: toggle(base.expansion, row.path) };
    expect(project(next)).toEqual(projectRows(next));
  });
});

describe('errors', () => {
  it('requires a row dimension and rejects unknown ones', () => {
    expect(() => projectRows({ ...input(['product']), rowDimensionIds: [] })).toThrow(
      /at least one/,
    );
    expect(() => projectRows({ ...input(['product']), rowDimensionIds: ['nope'] })).toThrow(
      /unknown dimension/,
    );
  });
});

describe('searchMembers and reveal', () => {
  const intersections = buildIntersectionIndex({
    cubes: [demand],
    dimensions,
    rowDimensionIds: ['product', 'location'],
  });
  const search = (text: string, limit?: number, filters?: RowProjectionInput['filters']) =>
    searchMembers({
      dimensions,
      rowDimensionIds: ['product', 'location'],
      intersections,
      text,
      ...(limit === undefined ? {} : { limit }),
      ...(filters === undefined ? {} : { filters }),
    });
  const render = (path: NodePath) => path.map((n) => n.memberId).join('>');

  it('finds a first-dimension member once', () => {
    expect(search('laptops').matches.map(render)).toEqual(['laptops']);
  });

  it('finds a nested member under every existing outer combination', () => {
    // Location Z exists under C and Accessories only.
    expect(search('z').matches.map(render)).toEqual(['c>z', 'acc>z']);
    // "East" is an ancestor of Z, so it appears once per outer leaf where Z occurs.
    expect(search('east').matches.map(render)).toEqual(['c>east', 'acc>east']);
  });

  it('matches by code, ignores case, and returns nothing for empty text', () => {
    expect(search('DESKTOPS').matches.map(render)).toEqual(['desktops']);
    expect(search('  ').matches).toEqual([]);
    expect(search('no such member').matches).toEqual([]);
  });

  it('truncates at the limit', () => {
    const result = search('o', 2);
    expect(result.matches).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(search('z', 10).truncated).toBe(false);
  });

  it('finds only members the filters keep, in every row dimension', () => {
    expect(search('west').matches.map(render)).toEqual(['a>west', 'b>west']);
    expect(
      search('west', undefined, { product: { memberIds: ['b'] } }).matches.map(render),
    ).toEqual(['b>west']);
    // Laptops exist only in the West, so a filter to the East hides them.
    expect(search('laptops', undefined, { location: { text: 'z' } }).matches).toEqual([]);
    expect(search('desktops', undefined, { location: { text: 'z' } }).matches.map(render)).toEqual([
      'desktops',
    ]);
    // An empty filter changes nothing.
    expect(search('west', undefined, { product: { text: ' ' } }).matches.map(render)).toEqual([
      'a>west',
      'b>west',
    ]);
  });

  it('feeds reveal with a filter, and the match is a row of the filtered view', () => {
    const filters = { location: { memberIds: ['y'] } };
    const [match] = search('a', undefined, filters).matches.filter(
      (path) => path[path.length - 1]?.memberId === 'a',
    );
    expect(render(match as NodePath)).toBe('a');
    const state = reveal(createExpansion(), match as NodePath, dimensions);
    const rows = projectRows(input(['product', 'location'], state, { filters }));
    expect(rows.some((row) => row.key === 'product:a')).toBe(true);
  });

  it('feeds reveal so the match becomes a visible row', () => {
    const [match] = search('y').matches;
    expect(render(match as NodePath)).toBe('a>y');
    const state = reveal(createExpansion(), match as NodePath, dimensions);
    const rows = projectRows(input(['product', 'location'], state));
    const target = rows.find((r) => r.key === 'product:a/location:y');
    expect(target).toBeDefined();
    expect(shape(rows)).toContain('l:y');
  });
});
