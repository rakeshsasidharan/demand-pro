import { encodeMembers, type CompactMembers } from '@demandpro/domain';

/** [id, parentId | undefined, sortOrder, name?, attributes?] */
export type TreeSpec = readonly (readonly [
  string,
  string | undefined,
  number,
  string?,
  Record<string, string | number | boolean | null>?,
])[];

/** Builds a compact member payload from a tree description; entries keep the given order. */
export function compactTree(spec: TreeSpec): CompactMembers {
  const children = new Set(spec.map(([, parent]) => parent));
  const depths = new Map<string, number>();
  for (const [id, parent] of spec) {
    depths.set(id, parent === undefined ? 0 : (depths.get(parent) ?? 0) + 1);
  }
  const depthOf = (id: string): number => depths.get(id) ?? 0;
  return encodeMembers(
    spec.map(([id, parentId, sortOrder, name, attributes]) => ({
      id,
      code: id,
      name: name ?? id,
      parentId,
      levelIndex: depthOf(id),
      sortOrder,
      isLeaf: !children.has(id),
      attributes,
    })),
  );
}

/**
 * Product: All → Laptops (A, B), Desktops (C), plus Accessories as a direct
 * leaf of All (ragged). Listed out of sort order on purpose.
 */
export const PRODUCT_TREE: TreeSpec = [
  ['all', undefined, 0, 'All'],
  ['desktops', 'all', 2, 'Desktops'],
  ['c', 'desktops', 1, 'C'],
  ['laptops', 'all', 1, 'Laptops'],
  ['b', 'laptops', 2, 'B'],
  ['a', 'laptops', 1, 'A'],
  ['acc', 'all', 3, 'Accessories'],
];

/** Location: All → West (X, Y), East (Z). */
export const LOCATION_TREE: TreeSpec = [
  ['all', undefined, 0, 'All'],
  ['west', 'all', 1, 'West'],
  ['x', 'west', 1, 'X'],
  ['y', 'west', 2, 'Y'],
  ['east', 'all', 2, 'East'],
  ['z', 'east', 1, 'Z'],
];

/** Flat dimension of `n` leaves under a root. */
export function flatTree(n: number, prefix = 'm'): TreeSpec {
  return [
    ['root', undefined, 0, 'Root'],
    ...Array.from({ length: n }, (_, i): [string, string, number] => [`${prefix}${i}`, 'root', i]),
  ];
}
