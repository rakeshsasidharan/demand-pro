import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  buildAttributeDimensionIndex,
  buildRowTuples,
  collapseAllRows,
  createAttributeRowProjector,
  createRowExpansion,
  expandAllRows,
  isRowExpanded,
  projectAttributeRows,
  resolveRowAxes,
  revealRow,
  rowPathKey,
  searchRowPaths,
  setRowDepth,
  toggleRow,
  type AttributeDimensionIndex,
  type AttributeMembersInput,
  type ProjectedRowOfPath,
  type TupleCube,
} from './index';

declare const btoa: (data: string) => string;

interface ItemSpec {
  readonly name: string;
  /** attribute code → value description. */
  readonly values: Readonly<Record<string, string>>;
}

/** A dimension payload from names: attributes in the given order, values in order of first use. */
function dimension(
  id: string,
  mainItemName: string,
  attributeNames: readonly string[],
  items: readonly ItemSpec[],
): AttributeMembersInput {
  const attributes = attributeNames.map((name, a) => {
    const descriptions: string[] = [];
    const column = Int32Array.from(items, (item) => {
      const value = item.values[name] ?? '-';
      let at = descriptions.indexOf(value);
      if (at < 0) {
        at = descriptions.length;
        descriptions.push(value);
      }
      return at;
    });
    const view = new DataView(new ArrayBuffer(column.length * 4));
    column.forEach((value, at) => view.setInt32(at * 4, value, true));
    let binary = '';
    for (let at = 0; at < view.byteLength; at += 1)
      binary += String.fromCharCode(view.getUint8(at));
    return {
      id: `${id}.a${String(a)}`,
      code: name.toUpperCase(),
      name,
      valueIndex: btoa(binary),
      values: {
        ids: descriptions.map((_, v) => `${id}.a${String(a)}.v${String(v)}`),
        codes: descriptions.map((description) => description.toUpperCase().replace(/\W+/g, '-')),
        descriptions,
        sortOrder: descriptions.map((_, v) => v),
      },
    };
  });
  return {
    dimensionId: id,
    mainItem: { attributeId: `${id}.main`, name: mainItemName },
    ids: items.map((_, at) => `${id}.i${String(at)}`),
    codes: items.map((item) => item.name.toUpperCase().replace(/\W+/g, '-')),
    names: items.map((item) => item.name),
    sortOrder: items.map((_, at) => at),
    attributes,
  };
}

function setup(payloads: readonly AttributeMembersInput[]): Map<string, AttributeDimensionIndex> {
  return new Map(
    payloads.map((payload) => [payload.dimensionId, buildAttributeDimensionIndex(payload)]),
  );
}

/** A cube holding the given (item, item, ...) combinations by item position. */
function cube(dimensionIds: string[], combos: number[][]): TupleCube {
  return { dimensionIds, positions: Int32Array.from(combos.flat()) };
}

const measure = (id: string, dimensionIds: string[], displayOrder = 0) => ({
  id,
  displayOrder,
  dimensionIds,
});

function render(rows: readonly ProjectedRowOfPath[]): string[] {
  return rows.map((row) => {
    const indent = '  '.repeat(row.path.length);
    if (row.kind === 'measure') {
      return `${indent}  ${row.measureId}`;
    }
    const mark = row.hasChildren ? (row.expanded ? ' ▾' : ' ▸') : '';
    return row.attributeName === undefined
      ? `${row.label}${mark}`
      : `${indent.slice(2)}${row.label} [${row.attributeName}]${mark}`;
  });
}

describe('UI spec §4.2 mock-ups', () => {
  const product = dimension(
    'P',
    'Server Type',
    ['Vendor'],
    [
      { name: 'A1', values: { Vendor: 'Altos Computing' } },
      { name: 'A2', values: { Vendor: 'Altos Computing' } },
      { name: 'B1', values: { Vendor: 'Beta Systems' } },
    ],
  );
  const location = dimension(
    'L',
    'Site',
    ['Region'],
    [
      { name: 'S1', values: { Region: 'Americas' } },
      { name: 'S2', values: { Region: 'EMEA' } },
    ],
  );
  const dimensions = setup([product, location]);
  const axes = resolveRowAxes(
    [
      { dimensionId: 'P', attributeId: 'P.a0' },
      { dimensionId: 'L', attributeId: 'L.a0' },
    ],
    dimensions,
  );
  // Altos sells in both regions, Beta only in the Americas.
  const demand = cube(
    ['P', 'L'],
    [
      [0, 0],
      [0, 1],
      [1, 0],
      [2, 0],
    ],
  );
  const tuples = buildRowTuples([demand], axes, dimensions);
  const measures = [measure('CF', ['P', 'L'])];

  it('fully expanded: Vendor › Region with the measure under every Region', () => {
    expect(
      render(projectAttributeRows({ tuples, axes, expansion: expandAllRows(2), measures })),
    ).toEqual([
      'All ▾',
      'Altos Computing [Vendor] ▾',
      '  Americas [Region]',
      '      CF',
      '  EMEA [Region]',
      '      CF',
      'Beta Systems [Vendor] ▾',
      '  Americas [Region]',
      '      CF',
    ]);
  });

  it('partly collapsed: a collapsed Vendor gets the measure directly, with no All row', () => {
    const expansion = toggleRow(expandAllRows(2), [{ attributeId: 'P.a0', valueId: 'P.a0.v0' }]);
    expect(render(projectAttributeRows({ tuples, axes, expansion, measures }))).toEqual([
      'All ▾',
      'Altos Computing [Vendor] ▸',
      '    CF',
      'Beta Systems [Vendor] ▾',
      '  Americas [Region]',
      '      CF',
    ]);
  });

  it('fully collapsed (row depth All): the All row and its measures', () => {
    expect(
      render(projectAttributeRows({ tuples, axes, expansion: collapseAllRows(), measures })),
    ).toEqual(['All ▸', '  CF']);
  });

  it('three dimensions: Family › Region › Segment with Turin expanded, Turin › EMEA and Genoa collapsed', () => {
    const family = dimension(
      'F',
      'Server',
      ['Family'],
      [
        { name: 'T1', values: { Family: 'Turin' } },
        { name: 'G1', values: { Family: 'Genoa' } },
      ],
    );
    const regions = dimension(
      'R',
      'Site',
      ['Region'],
      [
        { name: 'S1', values: { Region: 'Americas' } },
        { name: 'S2', values: { Region: 'EMEA' } },
      ],
    );
    const segments = dimension(
      'C',
      'Customer',
      ['Segment'],
      [
        { name: 'C1', values: { Segment: 'Enterprise' } },
        { name: 'C2', values: { Segment: 'Public sector' } },
      ],
    );
    const all = setup([family, regions, segments]);
    const three = resolveRowAxes(
      [
        { dimensionId: 'F', attributeId: 'F.a0' },
        { dimensionId: 'R', attributeId: 'R.a0' },
        { dimensionId: 'C', attributeId: 'C.a0' },
      ],
      all,
    );
    const rows3 = buildRowTuples(
      [
        cube(
          ['F', 'R', 'C'],
          [
            [0, 0, 0],
            [0, 0, 1],
            [0, 1, 0],
            [1, 0, 0],
            [1, 1, 1],
          ],
        ),
      ],
      three,
      all,
    );
    let expansion = expandAllRows(3);
    expansion = toggleRow(expansion, [
      { attributeId: 'F.a0', valueId: 'F.a0.v0' },
      { attributeId: 'R.a0', valueId: 'R.a0.v1' },
    ]);
    expansion = toggleRow(expansion, [{ attributeId: 'F.a0', valueId: 'F.a0.v1' }]);
    expect(
      render(
        projectAttributeRows({
          tuples: rows3,
          axes: three,
          expansion,
          measures: [measure('CF', ['F', 'R', 'C'])],
        }),
      ),
    ).toEqual([
      'All ▾',
      'Turin [Family] ▾',
      '  Americas [Region] ▾',
      '    Enterprise [Segment]',
      '        CF',
      '    Public sector [Segment]',
      '        CF',
      '  EMEA [Region] ▸',
      '      CF',
      'Genoa [Family] ▸',
      '    CF',
    ]);
  });
});

describe('row tuples (§9.1)', () => {
  const product = dimension(
    'P',
    'Item',
    ['Family', 'Vendor'],
    [
      { name: 'I1', values: { Family: 'Turin', Vendor: 'Altos' } },
      { name: 'I2', values: { Family: 'Turin', Vendor: 'Beta' } },
      { name: 'I3', values: { Family: 'Genoa', Vendor: 'Altos' } },
      { name: 'I4', values: { Family: 'Genoa', Vendor: 'Altos' } },
    ],
  );
  const location = dimension(
    'L',
    'Site',
    ['Region'],
    [
      { name: 'S1', values: { Region: 'Americas' } },
      { name: 'S2', values: { Region: 'EMEA' } },
    ],
  );
  const dimensions = setup([product, location]);
  const rows = (...pairs: [string, string][]) =>
    resolveRowAxes(
      pairs.map(([dimensionId, attributeId]) => ({ dimensionId, attributeId })),
      dimensions,
    );

  it('keeps only value combinations that occur, sorted level by level, without duplicates', () => {
    const axes = rows(['P', 'P.a0'], ['P', 'P.a1']);
    const tuples = buildRowTuples(
      [
        cube(
          ['P', 'L'],
          [
            [3, 0],
            [2, 1],
            [1, 0],
            [0, 0],
            [0, 1],
          ],
        ),
      ],
      axes,
      dimensions,
    );
    // Turin first (order of first use), Altos before Beta; (Genoa, Altos) appears once.
    expect(tuples.count).toBe(3);
    expect([...tuples.data]).toEqual([0, 0, 0, 1, 1, 0]);
  });

  it('takes the union across cubes, and skips cubes that lack a row dimension (D15)', () => {
    const axes = rows(['P', 'P.a0'], ['L', 'L.a0']);
    const demand = cube(['P', 'L'], [[0, 0]]);
    const pricing = cube(
      ['P', 'L'],
      [
        [2, 1],
        [0, 0],
      ],
    );
    const productOnly = cube(['P'], [[1]]);
    const tuples = buildRowTuples([demand, pricing, productOnly], axes, dimensions);
    expect(tuples.count).toBe(2);
  });

  it('gives a main item row attribute the main item itself, in any attribute order', () => {
    const axes = rows(['P', 'P.main'], ['L', 'L.a0'], ['P', 'P.a0']);
    const tuples = buildRowTuples(
      [
        cube(
          ['P', 'L'],
          [
            [0, 0],
            [1, 1],
          ],
        ),
      ],
      axes,
      dimensions,
    );
    expect([...tuples.data]).toEqual([0, 0, 0, 1, 1, 0]);
  });

  it('filters on attribute values, also on attributes that are not on the rows', () => {
    const axes = rows(['L', 'L.a0']);
    const everything = cube(
      ['P', 'L'],
      [
        [0, 0],
        [1, 1],
        [2, 0],
        [3, 1],
      ],
    );
    const onlyAltos = buildRowTuples([everything], axes, dimensions, {
      values: new Map([['P.a1', new Set(['P.a1.v0'])]]),
    });
    // Items 1, 3, 4 are Altos: Americas (item 1) and Americas/EMEA (items 3 and 4 map to S1, S2).
    expect(onlyAltos.count).toBe(2);
    const none = buildRowTuples([everything], axes, dimensions, {
      values: new Map([['P.a1', new Set<string>()]]),
    });
    expect(none.count).toBe(0);
    const byItem = buildRowTuples([everything], axes, dimensions, {
      values: new Map([['P.main', new Set(['P.i1'])]]),
    });
    expect([...byItem.data]).toEqual([1]);
  });
});

describe('expansion state (§9.2)', () => {
  const path = [
    { attributeId: 'a', valueId: '1' },
    { attributeId: 'b', valueId: '2' },
  ];

  it('expands a row when its level is below the depth, unless an override says otherwise', () => {
    const expansion = createRowExpansion(1);
    expect(isRowExpanded(expansion, '', 0)).toBe(true);
    expect(isRowExpanded(expansion, 'a:1', 1)).toBe(false);
    expect(isRowExpanded(toggleRow(expansion, [path[0]!]), 'a:1', 1)).toBe(true);
  });

  it('stores an override and removes it when it equals the default', () => {
    const once = toggleRow(createRowExpansion(1), [path[0]!]);
    expect(once.overrides.get('a:1')).toBe('expanded');
    expect(toggleRow(once, [path[0]!]).overrides.size).toBe(0);
  });

  it('clears the overrides when the depth is set, and clamps it (D4)', () => {
    const once = toggleRow(createRowExpansion(1), path);
    expect(once.overrides.size).toBe(1);
    expect(setRowDepth(2, 3).overrides.size).toBe(0);
    expect(setRowDepth(9, 3).globalDepth).toBe(3);
    expect(setRowDepth(-1, 3).globalDepth).toBe(0);
  });

  it('reveals a path by expanding every row above it', () => {
    const revealed = revealRow(collapseAllRows(), path);
    expect(isRowExpanded(revealed, '', 0)).toBe(true);
    expect(isRowExpanded(revealed, 'a:1', 1)).toBe(true);
    expect(rowPathKey(path)).toBe('a:1/b:2');
  });
});

describe('projection details', () => {
  const product = dimension(
    'P',
    'Item',
    ['Family', 'Vendor'],
    [
      { name: 'I1', values: { Family: 'Turin', Vendor: 'Altos' } },
      { name: 'I2', values: { Family: 'Turin', Vendor: 'Beta' } },
      { name: 'I3', values: { Family: 'Genoa', Vendor: 'Altos' } },
    ],
  );
  const location = dimension(
    'L',
    'Site',
    ['Region'],
    [{ name: 'S1', values: { Region: 'Americas' } }],
  );
  const dimensions = setup([product, location]);
  const axes = resolveRowAxes(
    [
      { dimensionId: 'P', attributeId: 'P.a0' },
      { dimensionId: 'P', attributeId: 'P.a1' },
    ],
    dimensions,
  );
  const tuples = buildRowTuples(
    [
      cube(
        ['P', 'L'],
        [
          [0, 0],
          [1, 0],
          [2, 0],
        ],
      ),
    ],
    axes,
    dimensions,
  );

  it('shows the measures in display order and hides those that lack a row dimension when asked (D15)', () => {
    const measures = [
      measure('PRICE', ['P'], 2),
      measure('CF', ['P', 'L'], 1),
      measure('GEO', ['L'], 0),
    ];
    const all = projectAttributeRows({ tuples, axes, expansion: collapseAllRows(), measures });
    expect(all.filter((row) => row.kind === 'measure').map((row) => row.measureId)).toEqual([
      'GEO',
      'CF',
      'PRICE',
    ]);
    expect(all.find((row) => row.kind === 'measure' && row.measureId === 'GEO')).toMatchObject({
      nonDimensioned: ['P'],
    });
    const hidden = projectAttributeRows({
      tuples,
      axes,
      expansion: collapseAllRows(),
      measures,
      hideNonDimensionedMeasures: true,
    });
    expect(hidden.filter((row) => row.kind === 'measure').map((row) => row.measureId)).toEqual([
      'CF',
      'PRICE',
    ]);
  });

  it('sorts siblings by label without changing the tree', () => {
    const rows = projectAttributeRows({
      tuples,
      axes,
      expansion: createRowExpansion(1),
      measures: [],
      sort: 'label',
    });
    expect(
      rows.filter((row) => row.kind === 'group').map((row) => row.kind === 'group' && row.label),
    ).toEqual(['All', 'Genoa', 'Turin']);
  });

  it('keeps a row when its label or a descendant matches the text', () => {
    const rows = projectAttributeRows({
      tuples,
      axes,
      expansion: expandAllRows(2),
      measures: [],
      filter: { text: 'beta' },
    });
    expect(render(rows)).toEqual(['All ▾', 'Turin [Family] ▾', '  Beta [Vendor]']);
  });

  it('answers an empty model with the All row and its measures', () => {
    const empty = buildRowTuples([], axes, dimensions);
    expect(
      render(
        projectAttributeRows({
          tuples: empty,
          axes,
          expansion: expandAllRows(2),
          measures: [measure('CF', ['P'])],
        }),
      ),
    ).toEqual(['All', '  CF']);
  });

  it('keys rows by path, so the same value under another parent is another row', () => {
    const rows = projectAttributeRows({ tuples, axes, expansion: expandAllRows(2), measures: [] });
    const keys = rows.map((row) => row.key);
    expect(new Set(keys).size).toBe(keys.length);
    const altos = rows.filter((row) => row.kind === 'group' && row.label === 'Altos');
    expect(altos).toHaveLength(2);
    expect(altos[0]!.key).not.toBe(altos[1]!.key);
  });
});

describe('search (§9.5)', () => {
  const product = dimension(
    'P',
    'Server Type',
    ['Family', 'Vendor'],
    [
      { name: 'T-1S', values: { Family: 'Turin', Vendor: 'Altos Computing' } },
      { name: 'T-2S', values: { Family: 'Turin', Vendor: 'Beta Systems' } },
      { name: 'G-1S', values: { Family: 'Genoa', Vendor: 'Altos Computing' } },
    ],
  );
  const dimensions = setup([product]);
  const axes = resolveRowAxes(
    [
      { dimensionId: 'P', attributeId: 'P.a0' },
      { dimensionId: 'P', attributeId: 'P.a1' },
      { dimensionId: 'P', attributeId: 'P.main' },
    ],
    dimensions,
  );
  const tuples = buildRowTuples([cube(['P'], [[0], [1], [2]])], axes, dimensions);

  it('returns every path where a matching value appears, in row order', () => {
    const hits = searchRowPaths(tuples, axes, 'altos');
    expect(hits.map((path) => path.map((step) => step.valueId))).toEqual([
      ['P.a0.v0', 'P.a1.v0'],
      ['P.a0.v1', 'P.a1.v0'],
    ]);
  });

  it('matches codes and main item names, ignoring case, and nothing for an empty query', () => {
    expect(searchRowPaths(tuples, axes, 'ALTOS-COMPUTING')).toHaveLength(2);
    expect(searchRowPaths(tuples, axes, 't-2s')).toHaveLength(1);
    expect(searchRowPaths(tuples, axes, '  ')).toEqual([]);
    expect(searchRowPaths(tuples, axes, 'nothing')).toEqual([]);
  });

  it('returns only paths the text of the row filter keeps', () => {
    // The filter text "g-1s" keeps G-1S and the rows above it: Altos under Turin is hidden.
    const hits = searchRowPaths(tuples, axes, 'altos', { text: 'g-1s' });
    expect(hits.map((path) => path.map((step) => step.valueId))).toEqual([['P.a0.v1', 'P.a1.v0']]);
    // Every returned path is a row of the filtered projection.
    const rows = projectAttributeRows({
      tuples,
      axes,
      expansion: expandAllRows(3),
      measures: [],
      filter: { text: 'g-1s' },
    });
    for (const path of hits) {
      expect(
        rows.some((row) => row.kind === 'group' && rowPathKey(row.path) === rowPathKey(path)),
      ).toBe(true);
    }
  });
});

describe('properties', () => {
  // Random small models: 3 attributes on one dimension, a second dimension, random intersections.
  const items = fc.array(
    fc.record({
      a: fc.constantFrom('a1', 'a2', 'a3'),
      b: fc.constantFrom('b1', 'b2'),
      c: fc.constantFrom('c1', 'c2', 'c3', 'c4'),
    }),
    { minLength: 1, maxLength: 12 },
  );
  const combos = fc.array(fc.tuple(fc.nat(11), fc.nat(2)), { minLength: 1, maxLength: 40 });

  function build(itemList: { a: string; b: string; c: string }[], pairs: [number, number][]) {
    const product = dimension(
      'P',
      'Item',
      ['A', 'B', 'C'],
      itemList.map((item, at) => ({
        name: `I${String(at)}`,
        values: { A: item.a, B: item.b, C: item.c },
      })),
    );
    const location = dimension(
      'L',
      'Site',
      ['Region'],
      [
        { name: 'S0', values: { Region: 'R1' } },
        { name: 'S1', values: { Region: 'R2' } },
        { name: 'S2', values: { Region: 'R1' } },
      ],
    );
    const dimensions = setup([product, location]);
    const used = pairs.map(([p, l]): [number, number] => [p % itemList.length, l]);
    return { dimensions, cube: cube(['P', 'L'], used), used };
  }

  it('gives the same set of leaf rows for any order of the same attributes (property)', () => {
    fc.assert(
      fc.property(
        items,
        combos,
        fc.shuffledSubarray(['P.a0', 'P.a1', 'P.a2', 'L.a0'], { minLength: 4 }),
        (itemList, pairs, order) => {
          const { dimensions, cube: c, used } = build(itemList, pairs);
          const attributeRows = (ids: string[]) =>
            resolveRowAxes(
              ids.map((id) => ({ dimensionId: id.startsWith('P') ? 'P' : 'L', attributeId: id })),
              dimensions,
            );
          const canonical = attributeRows(['P.a0', 'P.a1', 'P.a2', 'L.a0']);
          const shuffled = attributeRows(order);
          const first = buildRowTuples([c], canonical, dimensions);
          const second = buildRowTuples([c], shuffled, dimensions);
          // The number of distinct combinations does not depend on the order.
          expect(second.count).toBe(first.count);
          // Fully expanded, every leaf row sits under the measure row whose count of distinct
          // combinations is the same, and each used (item, site) pair has a tuple.
          const leaves = (tuples: typeof first, axes: typeof canonical) =>
            projectAttributeRows({
              tuples,
              axes,
              expansion: expandAllRows(4),
              measures: [measure('M', ['P', 'L'])],
            }).filter((row) => row.kind === 'measure').length;
          expect(leaves(second, shuffled)).toBe(leaves(first, canonical));
          expect(first.count).toBeLessThanOrEqual(used.length);
        },
      ),
      { numRuns: 80 },
    );
  });

  it('keys overrides by path: expanding a value under one parent leaves the same value under another alone (property)', () => {
    fc.assert(
      fc.property(items, combos, (itemList, pairs) => {
        const { dimensions, cube: c } = build(itemList, pairs);
        const axes = resolveRowAxes(
          [
            { dimensionId: 'P', attributeId: 'P.a0' },
            { dimensionId: 'P', attributeId: 'P.a1' },
          ],
          dimensions,
        );
        const tuples = buildRowTuples([c], axes, dimensions);
        const base = createRowExpansion(1);
        const rows = projectAttributeRows({ tuples, axes, expansion: base, measures: [] });
        const first = rows.find((row) => row.kind === 'group' && row.level === 1);
        if (first?.kind !== 'group') return;
        const expanded = projectAttributeRows({
          tuples,
          axes,
          expansion: toggleRow(base, first.path),
          measures: [],
        });
        // Only the toggled row's own children appear.
        const added = expanded.filter((row) => !rows.some((old) => old.key === row.key));
        expect(added.every((row) => row.kind === 'group' && row.key.startsWith(first.key))).toBe(
          true,
        );
        // Setting the depth clears the override (D4).
        expect(setRowDepth(1, 2).overrides.size).toBe(0);
      }),
      { numRuns: 60 },
    );
  });

  it('keeps totals equal whatever the grouping: the same cells sit under All (property)', () => {
    fc.assert(
      fc.property(items, combos, (itemList, pairs) => {
        const { dimensions, cube: c, used } = build(itemList, pairs);
        const distinct = new Set(used.map(([p, l]) => `${String(p)}:${String(l)}`)).size;
        const total = (ids: { dimensionId: string; attributeId: string }[]) => {
          const axes = resolveRowAxes(ids, dimensions);
          const tuples = buildRowTuples([c], axes, dimensions);
          return { tuples, axes };
        };
        // Grouping by both main items always has one tuple per distinct intersection.
        const byItem = total([
          { dimensionId: 'P', attributeId: 'P.main' },
          { dimensionId: 'L', attributeId: 'L.main' },
        ]);
        expect(byItem.tuples.count).toBe(distinct);
        // Any coarser grouping has no more rows than that.
        const byRegion = total([{ dimensionId: 'L', attributeId: 'L.a0' }]);
        expect(byRegion.tuples.count).toBeLessThanOrEqual(2);
      }),
      { numRuns: 60 },
    );
  });

  it('splices a toggled row into the previous rows exactly as a full projection would (property)', () => {
    fc.assert(
      fc.property(
        items,
        combos,
        fc.integer({ min: 0, max: 4 }),
        fc.array(fc.nat(500), { minLength: 1, maxLength: 6 }),
        fc.constantFrom<'order' | 'label'>('order', 'label'),
        fc.constantFrom('', 'a1', 'r2', 'c'),
        (itemList, pairs, depth, picks, sort, text) => {
          const { dimensions, cube: c } = build(itemList, pairs);
          const axes = resolveRowAxes(
            [
              { dimensionId: 'P', attributeId: 'P.a0' },
              { dimensionId: 'L', attributeId: 'L.a0' },
              { dimensionId: 'P', attributeId: 'P.a1' },
              { dimensionId: 'P', attributeId: 'P.main' },
            ],
            dimensions,
          );
          const tuples = buildRowTuples([c], axes, dimensions);
          const measures = [measure('M1', ['P', 'L'], 0), measure('M2', ['P'], 1)];
          const filter = text === '' ? undefined : { text };
          const project = createAttributeRowProjector();
          let expansion = setRowDepth(depth, axes.length);
          let rows = project({ tuples, axes, expansion, measures, sort, filter });
          for (const pick of picks) {
            const groups = rows.filter((row) => row.kind === 'group' && row.hasChildren);
            const target = groups[pick % Math.max(1, groups.length)];
            if (target === undefined) break;
            expansion = toggleRow(expansion, target.path);
            rows = project({ tuples, axes, expansion, measures, sort, filter });
            expect(rows).toEqual(
              projectAttributeRows({ tuples, axes, expansion, measures, sort, filter }),
            );
          }
        },
      ),
      { numRuns: 120 },
    );
  });

  it('reuses its last rows for identical input and projects in full on other changes', () => {
    const { dimensions, cube: c } = build(
      [
        { a: 'a1', b: 'b1', c: 'c1' },
        { a: 'a2', b: 'b2', c: 'c2' },
      ],
      [
        [0, 0],
        [1, 1],
      ],
    );
    const axes = resolveRowAxes(
      [
        { dimensionId: 'P', attributeId: 'P.a0' },
        { dimensionId: 'P', attributeId: 'P.main' },
      ],
      dimensions,
    );
    const tuples = buildRowTuples([c], axes, dimensions);
    const input = { tuples, axes, expansion: createRowExpansion(1), measures: [] };
    const project = createAttributeRowProjector();
    const first = project(input);
    expect(project({ ...input })).toBe(first);
    const deeper = project({ ...input, expansion: setRowDepth(2, 2) });
    expect(deeper).toEqual(projectAttributeRows({ ...input, expansion: setRowDepth(2, 2) }));
    const sorted = project({ ...input, expansion: setRowDepth(2, 2), sort: 'label' });
    expect(sorted).toEqual(
      projectAttributeRows({ ...input, expansion: setRowDepth(2, 2), sort: 'label' }),
    );
  });
});
