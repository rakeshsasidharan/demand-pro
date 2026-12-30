import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  decodeAnyDocument,
  encodeAttributeDocument,
  type StandardAttributeDimension,
} from './attribute_document';
import { conversionSummary, convertToAttributes } from './convert_attributes';
import type { DocumentDimension, ModelDocument } from './document';
import { encodeDocument } from './document';
import { Counters, addMember, buildDemoDocument, clone, emptyColumns } from './test_support';
import { validateAttributeDocument } from './validate_attribute_document';

interface Node {
  name: string;
  /** The level this member sits on (index into the dimension's level names). */
  level: number;
  children?: Node[];
  attrs?: Record<string, string | number | boolean | null>;
}

/**
 * A document with one tree dimension built from `roots` (levels top to leaf), plus the demo's
 * time dimension. The cube holds the leaves.
 */
function treeDocument(levelNames: string[], roots: Node[]): ModelDocument {
  const demo = buildDemoDocument({ products: 1, locations: 1, years: 1 });
  const time = demo.dimensions.find((d) => d.kind === 'time') as DocumentDimension;
  const counters = new Counters({ ...demo.nextId });
  const id = counters.take('dimension');
  const levels = levelNames.map((name, depth) => ({ id: counters.take('level'), name, depth }));
  const members = emptyColumns(false);
  const rootId = counters.take('member');
  addMember(members, {
    id: rootId,
    code: 'ALL',
    name: 'All',
    parentId: null,
    levelId: null,
    sortOrder: 0,
  });
  const keys = new Set<string>();
  const walk = (nodes: Node[], parentId: string, leaves: string[]): void => {
    nodes.forEach((node, at) => {
      const memberId = counters.take('member');
      addMember(members, {
        id: memberId,
        code: `M${memberId}`,
        name: node.name,
        parentId,
        levelId: (levels[node.level] as { id: string }).id,
        sortOrder: at,
      });
      for (const key of Object.keys(node.attrs ?? {})) {
        keys.add(key);
      }
      if (node.children === undefined || node.children.length === 0) {
        leaves.push(memberId);
      } else {
        walk(node.children, memberId, leaves);
      }
    });
  };
  const leaves: string[] = [];
  walk(roots, rootId, leaves);
  // Free-form attribute columns, filled by member order.
  const flat: Node[] = [];
  const flatten = (nodes: Node[]): void => {
    for (const node of nodes) {
      flat.push(node);
      flatten(node.children ?? []);
    }
  };
  flatten(roots);
  for (const key of keys) {
    members.attributes[key] = [null, ...flat.map((node) => node.attrs?.[key] ?? null)];
  }
  const dimension: DocumentDimension = {
    id,
    code: 'SERVER',
    name: 'Server',
    kind: 'standard',
    levels,
    members,
  };
  const cubeId = counters.take('cube');
  const cube = {
    id: cubeId,
    code: 'CUBE',
    name: 'Cube',
    dimensionIds: [id],
    intersections: { ids: leaves.map(() => counters.take('intersection')), members: [leaves] },
  };
  const measures = demo.measures.map((measure) => ({ ...measure, cubeId }));
  return {
    ...demo,
    nextId: counters.snapshot(),
    dimensions: [dimension, time],
    cubes: [cube],
    measures,
    worksheets: [
      {
        ...(demo.worksheets[0] as ModelDocument['worksheets'][number]),
        rowDimensionIds: [id],
        defaultView: { rowDepths: { [id]: 1 }, timeDepth: 1 },
      },
    ],
  };
}

const standard = (doc: { dimensions: unknown[] }, code: string): StandardAttributeDimension =>
  (doc.dimensions as StandardAttributeDimension[]).find(
    (d) => d.code === code,
  ) as StandardAttributeDimension;

/** The value of a main item for an attribute, as its list entry's description. */
function valueOf(
  dimension: StandardAttributeDimension,
  itemCode: string,
  attributeCode: string,
): string {
  const row = dimension.mainItems.names.indexOf(itemCode);
  const attribute = dimension.attributes.find((a) => a.code === attributeCode);
  if (row < 0 || attribute === undefined) {
    throw new Error(`no ${itemCode} / ${attributeCode}`);
  }
  const position = (dimension.mainItems.valueIndex[attribute.id] as Int32Array)[row] as number;
  return attribute.values.descriptions[position] as string;
}

describe('convertToAttributes', () => {
  it('converts the demo model into a valid attribute document with the same leaf ids', () => {
    const tree = buildDemoDocument();
    const { document } = convertToAttributes(tree);
    expect(() => validateAttributeDocument(document)).not.toThrow();
    const product = tree.dimensions.find((d) => d.code === 'PRODUCT') as DocumentDimension;
    const leafIds = product.members.ids.filter(
      (id) => !product.members.parentIds.includes(id) && id !== product.members.ids[0],
    );
    expect([...standard(document, 'PRODUCT').mainItems.ids].sort()).toEqual([...leafIds].sort());
    // Cubes, and so every value and hold keyed by their intersections, are untouched.
    expect(document.cubes).toEqual(tree.cubes);
    expect(document.measures.map((m) => m.id)).toEqual(tree.measures.map((m) => m.id));
    expect(document.scenarios).toEqual(tree.scenarios);
  });

  it('names the main item after the deepest level and makes an attribute of every level above', () => {
    const { document } = convertToAttributes(buildDemoDocument());
    const product = standard(document, 'PRODUCT');
    expect(product.mainItem.name).toBe('Product');
    expect(product.attributes.map((a) => a.code)).toEqual(['CATEGORY', 'FAMILY', 'GROUP']);
    expect(standard(document, 'LOCATION').attributes.map((a) => a.code)).toEqual([
      'REGION',
      'GROUP',
    ]);
  });

  it('drops the time root and keeps the time tree', () => {
    const tree = buildDemoDocument();
    const { document } = convertToAttributes(tree);
    const time = document.dimensions.find((d) => d.kind === 'time');
    if (time?.kind !== 'time') {
      throw new Error('no time dimension');
    }
    const timeTree = tree.dimensions.find((d) => d.kind === 'time') as DocumentDimension;
    expect(time.members.ids).toHaveLength(timeTree.members.ids.length - 1);
    expect(time.members.levels.slice(0, 3)).toEqual(['year', 'year', 'quarter']);
    expect(time.members.parentIds[0]).toBeNull();
  });

  const hardware: Node[] = [
    {
      name: 'Altos Computing',
      level: 0,
      children: [
        { name: 'R100', level: 1, attrs: { Tier: 'gold', Racks: 2, Liquid: true } },
        { name: 'R200', level: 1, attrs: { Tier: null, Racks: 4, Liquid: false } },
      ],
    },
    {
      name: 'Beta Systems',
      level: 0,
      children: [{ name: 'B1', level: 1, attrs: { Tier: 'gold' } }],
    },
    // The same name again, under another parent: one value (D31).
    { name: 'Altos Computing', level: 0, children: [{ name: 'R300', level: 1 }] },
  ];

  it('merges members with the same name into one value, with a code made from the name', () => {
    const { document } = convertToAttributes(treeDocument(['Vendor', 'Server Type'], hardware));
    const server = standard(document, 'SERVER');
    const vendor = server.attributes.find(
      (a) => a.code === 'VENDOR',
    ) as StandardAttributeDimension['attributes'][number];
    expect(vendor.values.codes).toEqual(['ALTOS-COMPUTING', 'BETA-SYSTEMS', '-']);
    expect(vendor.values.descriptions).toEqual(['Altos Computing', 'Beta Systems', '-']);
    for (const code of ['R100', 'R200', 'R300']) {
      const row = server.mainItems.names.indexOf(code);
      const position = (server.mainItems.valueIndex[vendor.id] as Int32Array)[row] as number;
      expect(vendor.values.codes[position]).toBe('ALTOS-COMPUTING');
    }
    expect(server.mainItem.name).toBe('Server Type');
    expect(() => validateAttributeDocument(document)).not.toThrow();
  });

  it('numbers codes that collide: -2, -3 in order', () => {
    const roots: Node[] = ['A b', 'A-B', 'a  B!'].map((name) => ({
      name,
      level: 0,
      children: [{ name: `${name} item`, level: 1 }],
    }));
    const { document } = convertToAttributes(treeDocument(['Group', 'Item'], roots));
    const group = standard(document, 'SERVER')
      .attributes[0] as StandardAttributeDimension['attributes'][number];
    expect(group.values.codes).toEqual(['A-B', 'A-B-2', 'A-B-3', '-']);
  });

  it('turns free-form attributes of leaf members into attributes and reports non-leaf ones', () => {
    const roots: Node[] = [
      {
        name: 'Vendor 1',
        level: 0,
        attrs: { Note: 'dropped' },
        children: [
          { name: 'S1', level: 1, attrs: { Vendor: 'x', Racks: 2, Liquid: true } },
          { name: 'S2', level: 1, attrs: { Racks: 4 } },
        ],
      },
    ];
    const { document, report } = convertToAttributes(treeDocument(['Vendor', 'Server'], roots));
    const server = standard(document, 'SERVER');
    // The key "Vendor" collides with the level attribute's code.
    expect(server.attributes.map((a) => a.code)).toEqual([
      'VENDOR',
      'VENDOR-ATTR',
      'RACKS',
      'LIQUID',
    ]);
    expect(valueOf(server, 'S1', 'RACKS')).toBe('2');
    expect(valueOf(server, 'S1', 'LIQUID')).toBe('true');
    expect(valueOf(server, 'S2', 'LIQUID')).toBe('-');
    expect(valueOf(server, 'S2', 'VENDOR-ATTR')).toBe('-');
    expect(report.droppedNonLeafAttributes).toEqual([
      { dimension: 'SERVER', attribute: 'Note', members: 1 },
    ]);
    expect(() => validateAttributeDocument(document)).not.toThrow();
  });

  it('gives a leaf above the deepest level its own name at its own level and - below it', () => {
    const roots: Node[] = [
      {
        name: 'Cat',
        level: 0,
        children: [{ name: 'Fam', level: 1, children: [{ name: 'Deep', level: 2 }] }],
      },
      { name: 'Loose', level: 0 },
      { name: 'Cat', level: 0, children: [{ name: 'Short', level: 1 }] },
    ];
    const { document } = convertToAttributes(treeDocument(['Category', 'Family', 'Item'], roots));
    const server = standard(document, 'SERVER');
    expect(server.mainItems.names).toEqual(['Deep', 'Loose', 'Short']);
    expect(valueOf(server, 'Loose', 'CATEGORY')).toBe('Loose');
    expect(valueOf(server, 'Loose', 'FAMILY')).toBe('-');
    expect(valueOf(server, 'Short', 'FAMILY')).toBe('Short');
    expect(() => validateAttributeDocument(document)).not.toThrow();
  });

  it('records the old non-leaf member ids in legacyScopes with the path they became', () => {
    const tree = treeDocument(['Vendor', 'Server'], hardware);
    const { document } = convertToAttributes(tree);
    const server = standard(document, 'SERVER');
    const vendor = server.attributes.find(
      (a) => a.code === 'VENDOR',
    ) as StandardAttributeDimension['attributes'][number];
    const dimension = tree.dimensions[0] as DocumentDimension;
    const altos = dimension.members.ids[
      dimension.members.names.indexOf('Altos Computing')
    ] as string;
    const root = dimension.members.ids[0] as string;
    const byMember = new Map(document.legacyScopes.map((scope) => [scope.memberId, scope.path]));
    expect(byMember.get(root)).toEqual([]);
    expect(byMember.get(altos)).toEqual([
      { attributeId: vendor.id, valueId: vendor.values.ids[0] },
    ]);
    // Leaf members kept their ids as main items, so they need no legacy entry.
    expect(byMember.has(server.mainItems.ids[0] as string)).toBe(false);
  });

  it('converts worksheets: attributes top to bottom, depth, 10-row cut, slicers dropped', () => {
    const tree = buildDemoDocument();
    const [product, location] = tree.dimensions as DocumentDimension[];
    const worksheet = tree.worksheets[0] as ModelDocument['worksheets'][number];
    tree.worksheets = [
      {
        ...worksheet,
        rowDimensionIds: [(product as DocumentDimension).id],
        slicerDimensionIds: [(location as DocumentDimension).id],
        defaultView: { rowDepths: { [(product as DocumentDimension).id]: 1 }, timeDepth: 1 },
      },
      {
        ...worksheet,
        id: String(tree.nextId.worksheet),
        name: 'Both',
        rowDimensionIds: [(product as DocumentDimension).id, (location as DocumentDimension).id],
        defaultView: {
          rowDepths: {
            [(product as DocumentDimension).id]: 3,
            [(location as DocumentDimension).id]: 1,
          },
          timeDepth: 0,
        },
      },
    ];
    tree.nextId.worksheet += 1;
    const { document, report } = convertToAttributes(tree);
    const [first, both] = document.worksheets;
    expect(first?.rows).toHaveLength(3);
    expect(first?.defaultView.rowDepth).toBe(1);
    expect(both?.rows).toHaveLength(5);
    // Product is fully expanded (3 levels), so the depth is 3 plus Location's 1.
    expect(both?.defaultView.rowDepth).toBe(4);
    expect(report.droppedSlicers).toEqual([{ worksheet: 'Demand plan', dimensions: ['LOCATION'] }]);
    expect(() => validateAttributeDocument(document)).not.toThrow();

    const wide = treeDocument(
      Array.from({ length: 10 }, (_, i) => `L${String(i)}`),
      [
        {
          name: 'a',
          level: 0,
          children: [
            {
              name: 'b',
              level: 1,
              children: [
                {
                  name: 'c',
                  level: 2,
                  children: [
                    {
                      name: 'd',
                      level: 3,
                      children: [
                        {
                          name: 'e',
                          level: 4,
                          children: [
                            {
                              name: 'f',
                              level: 5,
                              children: [
                                {
                                  name: 'g',
                                  level: 6,
                                  children: [
                                    {
                                      name: 'h',
                                      level: 7,
                                      children: [
                                        {
                                          name: 'i',
                                          level: 8,
                                          children: [{ name: 'j', level: 9 }],
                                        },
                                      ],
                                    },
                                  ],
                                },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    );
    const cut = convertToAttributes(wide);
    expect(cut.document.worksheets[0]?.rows).toHaveLength(10);
    expect(cut.report.cutWorksheets).toEqual([]);
    const twoDims = clone(wide);
    const dimensionId = (twoDims.dimensions[0] as DocumentDimension).id;
    (twoDims.worksheets[0] as ModelDocument['worksheets'][number]).rowDimensionIds = [
      dimensionId,
      dimensionId,
    ];
    expect(convertToAttributes(twoDims).report.cutWorksheets).toEqual(['Demand plan']);
  });

  it('drops editable levels and says so in the summary', () => {
    const tree = buildDemoDocument();
    const product = tree.dimensions[0] as DocumentDimension;
    (tree.measures[1] as { editableLevels?: Record<string, string[]> }).editableLevels = {
      [product.id]: [(product.levels[0] as { id: string }).id],
    };
    const { document, report } = convertToAttributes(tree);
    expect(document.measures[1]).not.toHaveProperty('editableLevels');
    expect(report.measuresWithEditableLevels).toEqual(['FORECAST']);
    expect(conversionSummary(report)).toContain('editable levels dropped from measures: FORECAST');
  });

  it('changes nothing the second time', () => {
    const first = convertToAttributes(buildDemoDocument()).document;
    const second = convertToAttributes(first);
    expect(second.document).toBe(first);
    expect(conversionSummary(second.report)).toBe('Converted the model to attribute dimensions');
  });

  it('survives encode and decode unchanged, and the reader still reads the tree format', async () => {
    const tree = buildDemoDocument();
    const { document } = convertToAttributes(tree);
    const stored = await encodeAttributeDocument(document);
    const back = await decodeAnyDocument('model', stored);
    expect(back).toEqual(document);
    const treeBack = await decodeAnyDocument('model', await encodeDocument(tree));
    expect(treeBack.format).toBe(1);
    expect(treeBack).toEqual(tree);
  });

  it('is valid and keeps every leaf under its own ancestors for random trees (property)', () => {
    const nodeArb: fc.Arbitrary<Node[]> = fc
      .array(
        fc.record({
          name: fc.constantFrom('Alpha', 'alpha', 'Beta Co', 'Gamma-1', 'Δ', '!!'),
          children: fc.array(
            fc.record({
              name: fc.constantFrom('x', 'y', 'z', 'W 1'),
              attr: fc.option(fc.constantFrom('p', 'q', 1, true), { nil: null }),
            }),
            { maxLength: 3 },
          ),
        }),
        { minLength: 1, maxLength: 4 },
      )
      .map((groups) =>
        groups.map((group) => ({
          name: group.name,
          level: 0,
          children:
            group.children.length === 0
              ? undefined
              : group.children.map((child, at) => ({
                  name: `${child.name}${String(at)}`,
                  level: 1,
                  attrs: { Tag: child.attr },
                })),
        })),
      );
    fc.assert(
      fc.property(nodeArb, (roots) => {
        const tree = treeDocument(['Group', 'Item'], roots);
        const { document } = convertToAttributes(tree);
        validateAttributeDocument(document);
        const server = standard(document, 'SERVER');
        const dimension = tree.dimensions[0] as DocumentDimension;
        const rowOf = new Map(dimension.members.ids.map((id, row) => [id, row]));
        server.mainItems.ids.forEach((id, item) => {
          const row = rowOf.get(id) as number;
          const parent = dimension.members.parentIds[row] as string;
          const parentName = dimension.members.names[rowOf.get(parent) as number] as string;
          const level = dimension.members.levelIds[row] === dimension.levels[0]?.id;
          const expected = level ? (dimension.members.names[row] as string) : parentName;
          const group = server.attributes[0] as StandardAttributeDimension['attributes'][number];
          const position = (server.mainItems.valueIndex[group.id] as Int32Array)[item] as number;
          expect(group.values.descriptions[position]).toBe(expected);
        });
      }),
      { numRuns: 60 },
    );
  });
});
