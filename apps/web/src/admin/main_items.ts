import {
  BLANK_VALUE_CODE,
  decodeIntersections,
  type AttributeMembersPayload,
  type CompactMembers,
} from '@demandpro/domain';

/** One entry of an attribute's value list, as the value pickers show it. */
export interface ValueOption {
  readonly id: string;
  readonly code: string;
  readonly description: string;
  readonly sortOrder: number;
}

/** An attribute of a dimension with its value list in sort order (tech spec §4.2). */
export interface AttributeColumn {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  /** In sort order; the blank value `-` is among them. */
  readonly values: readonly ValueOption[];
  readonly byId: ReadonlyMap<string, ValueOption>;
  /** The id of the blank value `-`, which a new main item starts with. */
  readonly blankId: string | undefined;
}

/** One main item with its value per attribute (attribute id → value id). */
export interface MainItemRow {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly sortOrder: number;
  readonly values: Readonly<Record<string, string>>;
}

/** The main items of a dimension decoded from `GET /dimensions/:id/members` (§8.2). */
export interface MainItems {
  readonly mainItem: { readonly attributeId: string; readonly name: string };
  /** In the payload's order; the Members table sorts them by name. */
  readonly attributes: readonly AttributeColumn[];
  /** In sort order. */
  readonly items: readonly MainItemRow[];
}

/** Decodes the columnar payload: per attribute a base64 `Int32Array` of value positions. */
export function decodeMainItems(payload: AttributeMembersPayload): MainItems {
  const count = payload.ids.length;
  const attributes = payload.attributes.map((attribute) => {
    const values = attribute.values.ids.map((id, at) => ({
      id,
      code: attribute.values.codes[at] ?? id,
      description: attribute.values.descriptions[at] ?? id,
      sortOrder: attribute.values.sortOrder[at] ?? at,
    }));
    const positions =
      count === 0
        ? new Int32Array(0)
        : decodeIntersections({ stride: 1, count, data: attribute.valueIndex });
    return {
      column: {
        id: attribute.id,
        code: attribute.code,
        name: attribute.name,
        values: [...values].sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id)),
        byId: new Map(values.map((value) => [value.id, value])),
        blankId: values.find((value) => value.code === BLANK_VALUE_CODE)?.id,
      },
      ids: values.map((value) => value.id),
      positions,
    };
  });
  const items = payload.ids.map((id, row) => ({
    id,
    code: payload.codes[row] ?? id,
    name: payload.names[row] ?? id,
    sortOrder: payload.sortOrder[row] ?? row,
    values: Object.fromEntries(
      attributes.flatMap(({ column, ids, positions }) => {
        const valueId = ids[positions[row] ?? -1];
        return valueId === undefined ? [] : [[column.id, valueId]];
      }),
    ),
  }));
  return {
    mainItem: payload.mainItem,
    attributes: attributes.map(({ column }) => column),
    items: items.sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id)),
  };
}

/** Attributes by name, as the Attributes tab and the Members table list them (no order, D27). */
export function attributesByName<T extends { readonly name: string }>(
  attributes: readonly T[],
): T[] {
  return [...attributes].sort((a, b) => a.name.localeCompare(b.name));
}

/** Main items whose code or name contains `query` (case-insensitive); all of them for "". */
export function searchMainItems(items: readonly MainItemRow[], query: string): MainItemRow[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') {
    return [...items];
  }
  return items.filter(
    (item) => item.code.toLowerCase().includes(needle) || item.name.toLowerCase().includes(needle),
  );
}

/** At most this many values are listed in a value picker; a count says how many more match. */
export const VALUE_PICKER_LIMIT = 100;

/** The values whose description or code contains `query`, the first {@link VALUE_PICKER_LIMIT}. */
export function matchValues(
  values: readonly ValueOption[],
  query: string,
): { values: ValueOption[]; total: number } {
  const needle = query.trim().toLowerCase();
  const matches =
    needle === ''
      ? values
      : values.filter(
          (value) =>
            value.description.toLowerCase().includes(needle) ||
            value.code.toLowerCase().includes(needle),
        );
  return { values: matches.slice(0, VALUE_PICKER_LIMIT), total: matches.length };
}

/** A main items file (tech spec §5) with the dimension's columns and its first items. */
export function mainItemsSampleCsv(mainItems: MainItems, rows = 3): string {
  const attributes = attributesByName(mainItems.attributes);
  const quote = (text: string): string =>
    /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  const header = ['code', 'name', ...attributes.map((attribute) => attribute.code)];
  const lines = mainItems.items.slice(0, rows).map((item) => [
    item.code,
    item.name,
    ...attributes.map((attribute) => {
      const code = attribute.byId.get(item.values[attribute.id] ?? '')?.code ?? BLANK_VALUE_CODE;
      return code === BLANK_VALUE_CODE ? '' : code;
    }),
  ]);
  const example =
    lines.length > 0 ? lines : [['ITEM-1', 'First item', ...attributes.map(() => '')]];
  return [header, ...example].map((line) => line.map(quote).join(',')).join('\n') + '\n';
}

/** The id of the All member the cube pages give a dimension's main items, which is not a main item. */
export const allMemberId = (dimensionId: string): string => `all:${dimensionId}`;

/**
 * The main items as a one-level tree under an All member, in the compact members format the
 * cube pages read (§8.2): positions in `ids` order, as the attribute intersections name them.
 */
export function mainItemsAsMembers(payload: AttributeMembersPayload): CompactMembers {
  const count = payload.ids.length;
  return {
    ids: [allMemberId(payload.dimensionId), ...payload.ids],
    codes: ['ALL', ...payload.codes],
    names: ['All', ...payload.names],
    parentIndex: [-1, ...payload.ids.map(() => 0)],
    levelIndex: [0, ...payload.ids.map(() => 1)],
    sortOrder: [0, ...payload.ids.map((_id, at) => at + 1)],
    isLeaf: [count === 0, ...payload.ids.map(() => true)],
  };
}
