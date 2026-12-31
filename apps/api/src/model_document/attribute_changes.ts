import type {
  AttributeDimensionView,
  CreateAttribute,
  CreateAttributeDimension,
  CreateMainItem,
  MainItemView,
  UpdateAttribute,
  UpdateAttributeDimension,
  UpdateMainItem,
} from '@demandpro/domain';
import { BLANK_VALUE_CODE } from '@demandpro/domain';
import type { ValueCounts } from '../event_log/value_counts';
import { ModelConstraintError, ModelValidationError, NotFoundError } from '../model/errors';
import {
  allocateAttributeIds,
  type AttributeModelDocument,
  type DocumentAttribute,
  type StandardAttributeDimension,
} from './attribute_document';
import type { ChangeEntry, NewDocumentScenario } from './document_change';

/**
 * Model changes on the attribute document (tech spec §4.5): dimensions with their main item
 * name, attributes, and main items with their values. Each takes document N and returns N+1 in
 * memory with the change record; `validateAttributeDocument` and `validateAttributeTransition`
 * (D16) run afterwards, in `prepare`.
 */
export interface AttributeChange<T> {
  readonly result: T;
  readonly document: AttributeModelDocument;
  /** Undefined when the request changes nothing: the model version stays. */
  readonly change: ChangeEntry | undefined;
  /** A value guard that needs the counts of the frozen scenarios (D16). */
  readonly guard?: (counts: ValueCounts) => void;
  /** A scenario the change creates. It starts empty, or as a copy of `copyFrom`. */
  readonly newScenario?: NewDocumentScenario<T>;
}

export function standardDimension(
  document: AttributeModelDocument,
  dimensionId: string,
): { index: number; dimension: StandardAttributeDimension } {
  const index = document.dimensions.findIndex((candidate) => candidate.id === dimensionId);
  const dimension = document.dimensions[index];
  if (dimension === undefined) {
    throw new NotFoundError('Dimension', dimensionId);
  }
  if (dimension.kind === 'time') {
    throw new ModelValidationError(
      'The time dimension is generated from the time configuration and cannot be edited here',
    );
  }
  return { index, dimension };
}

function withDimension(
  document: AttributeModelDocument,
  index: number,
  dimension: StandardAttributeDimension,
): AttributeModelDocument {
  return {
    ...document,
    dimensions: document.dimensions.map((existing, at) => (at === index ? dimension : existing)),
  };
}

export function dimensionView(dimension: StandardAttributeDimension): AttributeDimensionView {
  return {
    id: dimension.id,
    code: dimension.code,
    name: dimension.name,
    mainItem: { ...dimension.mainItem },
    attributes: dimension.attributes.map(({ id, code, name }) => ({ id, code, name })),
  };
}

export function mainItemView(dimension: StandardAttributeDimension, row: number): MainItemView {
  const values: Record<string, string> = {};
  for (const attribute of dimension.attributes) {
    const position = (dimension.mainItems.valueIndex[attribute.id] as Int32Array)[row] as number;
    values[attribute.id] = attribute.values.ids[position] as string;
  }
  return {
    id: dimension.mainItems.ids[row] as string,
    code: dimension.mainItems.codes[row] as string,
    name: dimension.mainItems.names[row] as string,
    values,
  };
}

function entry(
  entity: string,
  entityId: string,
  action: ChangeEntry['action'],
  summary: Record<string, unknown>,
): ChangeEntry {
  return { entity, entityId, action, summary };
}

// --- Dimensions ---------------------------------------------------------------------------

export function createDimension(
  document: AttributeModelDocument,
  input: CreateAttributeDimension,
): AttributeChange<AttributeDimensionView> {
  const [dimensionId] = allocateAttributeIds(document, 'dimension', 1).ids;
  const afterDimension = allocateAttributeIds(document, 'dimension', 1).document;
  const withAttribute = allocateAttributeIds(afterDimension, 'attribute', 1);
  const dimension: StandardAttributeDimension = {
    id: dimensionId as string,
    code: input.code,
    name: input.name,
    kind: 'standard',
    mainItem: { attributeId: withAttribute.ids[0] as string, name: input.mainItemName },
    attributes: [],
    mainItems: { ids: [], codes: [], names: [], sortOrders: [], valueIndex: {} },
  };
  return {
    result: dimensionView(dimension),
    document: { ...withAttribute.document, dimensions: [...document.dimensions, dimension] },
    change: entry('dimension', dimension.id, 'create', {
      code: input.code,
      name: input.name,
      mainItemName: input.mainItemName,
    }),
  };
}

export function updateDimension(
  document: AttributeModelDocument,
  dimensionId: string,
  input: UpdateAttributeDimension,
): AttributeChange<AttributeDimensionView> {
  const { index, dimension } = standardDimension(document, dimensionId);
  const changes: Record<string, { from: string; to: string }> = {};
  let next = dimension;
  if (input.name !== undefined && input.name !== dimension.name) {
    changes['name'] = { from: dimension.name, to: input.name };
    next = { ...next, name: input.name };
  }
  if (input.mainItemName !== undefined && input.mainItemName !== dimension.mainItem.name) {
    changes['mainItemName'] = { from: dimension.mainItem.name, to: input.mainItemName };
    next = { ...next, mainItem: { ...next.mainItem, name: input.mainItemName } };
  }
  if (Object.keys(changes).length === 0) {
    return { result: dimensionView(dimension), document, change: undefined };
  }
  return {
    result: dimensionView(next),
    document: withDimension(document, index, next),
    change: entry('dimension', dimensionId, 'update', { changes }),
  };
}

export function deleteDimension(
  document: AttributeModelDocument,
  dimensionId: string,
): AttributeChange<null> {
  const { dimension } = standardDimension(document, dimensionId);
  const blocking = [
    ...document.cubes
      .filter((cube) => cube.dimensionIds.includes(dimensionId))
      .map((cube) => ({
        kind: 'cube',
        id: cube.id,
        code: cube.code,
        count: 1,
        description: `cube ${cube.code} uses dimension ${dimension.code}`,
      })),
    ...document.worksheets
      .filter((worksheet) => worksheet.rows.some((row) => row.dimensionId === dimensionId))
      .map((worksheet) => ({
        kind: 'worksheet',
        id: worksheet.id,
        count: 1,
        description: `worksheet ${worksheet.name} groups its rows by dimension ${dimension.code}`,
      })),
  ];
  if (blocking.length > 0) {
    const first = blocking[0]!;
    throw new ModelConstraintError(
      `${first.description}${blocking.length > 1 ? ` (and ${String(blocking.length - 1)} more)` : ''}`,
      blocking,
    );
  }
  return {
    result: null,
    document: { ...document, dimensions: document.dimensions.filter((d) => d.id !== dimensionId) },
    change: entry('dimension', dimensionId, 'delete', { code: dimension.code }),
  };
}

// --- Attributes ---------------------------------------------------------------------------

function attributeOf(
  dimension: StandardAttributeDimension,
  attributeId: string,
): { at: number; attribute: DocumentAttribute } {
  const at = dimension.attributes.findIndex((candidate) => candidate.id === attributeId);
  const attribute = dimension.attributes[at];
  if (attribute === undefined) {
    throw new NotFoundError('Attribute', attributeId);
  }
  return { at, attribute };
}

/** A new attribute starts with the `-` value for every main item (§4.2). */
export function createAttribute(
  document: AttributeModelDocument,
  dimensionId: string,
  input: CreateAttribute,
): AttributeChange<AttributeDimensionView> {
  const { index, dimension } = standardDimension(document, dimensionId);
  const withAttribute = allocateAttributeIds(document, 'attribute', 1);
  const withValue = allocateAttributeIds(withAttribute.document, 'value', 1);
  const attribute: DocumentAttribute = {
    id: withAttribute.ids[0] as string,
    code: input.code,
    name: input.name,
    values: {
      ids: [withValue.ids[0] as string],
      codes: [BLANK_VALUE_CODE],
      descriptions: [BLANK_VALUE_CODE],
      sortOrders: [0],
    },
  };
  const next: StandardAttributeDimension = {
    ...dimension,
    attributes: [...dimension.attributes, attribute],
    mainItems: {
      ...dimension.mainItems,
      valueIndex: {
        ...dimension.mainItems.valueIndex,
        [attribute.id]: new Int32Array(dimension.mainItems.ids.length),
      },
    },
  };
  return {
    result: dimensionView(next),
    document: withDimension(withValue.document, index, next),
    change: entry('attribute', attribute.id, 'create', {
      dimensionId,
      code: input.code,
      name: input.name,
    }),
  };
}

export function updateAttribute(
  document: AttributeModelDocument,
  dimensionId: string,
  attributeId: string,
  input: UpdateAttribute,
): AttributeChange<AttributeDimensionView> {
  const { index, dimension } = standardDimension(document, dimensionId);
  const { at, attribute } = attributeOf(dimension, attributeId);
  if (attribute.name === input.name) {
    return { result: dimensionView(dimension), document, change: undefined };
  }
  const next: StandardAttributeDimension = {
    ...dimension,
    attributes: dimension.attributes.map((existing, position) =>
      position === at ? { ...existing, name: input.name } : existing,
    ),
  };
  return {
    result: dimensionView(next),
    document: withDimension(document, index, next),
    change: entry('attribute', attributeId, 'update', {
      changes: { name: { from: attribute.name, to: input.name } },
    }),
  };
}

/** The transition check refuses it, naming the worksheets that group by the attribute (D16). */
export function deleteAttribute(
  document: AttributeModelDocument,
  dimensionId: string,
  attributeId: string,
): AttributeChange<AttributeDimensionView> {
  const { index, dimension } = standardDimension(document, dimensionId);
  const { attribute } = attributeOf(dimension, attributeId);
  const { [attributeId]: _removed, ...valueIndex } = dimension.mainItems.valueIndex;
  void _removed;
  const next: StandardAttributeDimension = {
    ...dimension,
    attributes: dimension.attributes.filter((existing) => existing.id !== attributeId),
    mainItems: { ...dimension.mainItems, valueIndex },
  };
  return {
    result: dimensionView(next),
    document: withDimension(document, index, next),
    change: entry('attribute', attributeId, 'delete', { code: attribute.code, dimensionId }),
  };
}

// --- Main items ---------------------------------------------------------------------------

/** The position of a value in an attribute's list, from the ids the API takes (D29). */
function valuePositions(
  dimension: StandardAttributeDimension,
  values: Readonly<Record<string, string>>,
): Map<string, number> {
  const positions = new Map<string, number>();
  for (const [attributeId, valueId] of Object.entries(values)) {
    const attribute = dimension.attributes.find((candidate) => candidate.id === attributeId);
    if (attribute === undefined) {
      throw new ModelValidationError(
        `Attribute ${attributeId} is not an attribute of dimension ${dimension.code}`,
      );
    }
    const position = attribute.values.ids.indexOf(valueId);
    if (position < 0) {
      throw new ModelValidationError(
        `${valueId} is not a value of attribute ${attribute.code}: pick a value from its list`,
      );
    }
    positions.set(attributeId, position);
  }
  return positions;
}

function blankPosition(attribute: DocumentAttribute): number {
  return attribute.values.codes.indexOf(BLANK_VALUE_CODE);
}

function itemRow(dimension: StandardAttributeDimension, itemId: string): number {
  const row = dimension.mainItems.ids.indexOf(itemId);
  if (row < 0) {
    throw new NotFoundError('Main item', itemId);
  }
  return row;
}

export function createMainItem(
  document: AttributeModelDocument,
  dimensionId: string,
  input: CreateMainItem,
): AttributeChange<MainItemView> {
  const { index, dimension } = standardDimension(document, dimensionId);
  const given = valuePositions(dimension, input.values ?? {});
  const allocated = allocateAttributeIds(document, 'member', 1);
  const { mainItems } = dimension;
  const row = mainItems.ids.length;
  const valueIndex: Record<string, Int32Array> = {};
  for (const attribute of dimension.attributes) {
    const column = new Int32Array(row + 1);
    column.set(mainItems.valueIndex[attribute.id] as Int32Array);
    column[row] = given.get(attribute.id) ?? blankPosition(attribute);
    valueIndex[attribute.id] = column;
  }
  const next: StandardAttributeDimension = {
    ...dimension,
    mainItems: {
      ids: [...mainItems.ids, allocated.ids[0] as string],
      codes: [...mainItems.codes, input.code],
      names: [...mainItems.names, input.name],
      sortOrders: [...mainItems.sortOrders, Math.max(-1, ...mainItems.sortOrders) + 1],
      valueIndex,
    },
  };
  return {
    result: mainItemView(next, row),
    document: withDimension(allocated.document, index, next),
    change: entry('member', allocated.ids[0] as string, 'create', {
      dimensionId,
      code: input.code,
      name: input.name,
    }),
  };
}

/** Renames a main item and/or moves it to other values: its values move to the new groups. */
export function updateMainItem(
  document: AttributeModelDocument,
  dimensionId: string,
  itemId: string,
  input: UpdateMainItem,
): AttributeChange<MainItemView> {
  const { index, dimension } = standardDimension(document, dimensionId);
  const row = itemRow(dimension, itemId);
  const given = valuePositions(dimension, input.values ?? {});
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const names = [...dimension.mainItems.names];
  if (input.name !== undefined && input.name !== names[row]) {
    changes['name'] = { from: names[row], to: input.name };
    names[row] = input.name;
  }
  const valueIndex: Record<string, Int32Array> = { ...dimension.mainItems.valueIndex };
  for (const [attributeId, position] of given) {
    const column = valueIndex[attributeId] as Int32Array;
    if (column[row] !== position) {
      const attribute = dimension.attributes.find((a) => a.id === attributeId) as DocumentAttribute;
      changes[`values.${attribute.code}`] = {
        from: attribute.values.codes[column[row] as number],
        to: attribute.values.codes[position],
      };
      const copy = Int32Array.from(column);
      copy[row] = position;
      valueIndex[attributeId] = copy;
    }
  }
  if (Object.keys(changes).length === 0) {
    return { result: mainItemView(dimension, row), document, change: undefined };
  }
  const next: StandardAttributeDimension = {
    ...dimension,
    mainItems: { ...dimension.mainItems, names, valueIndex },
  };
  return {
    result: mainItemView(next, row),
    document: withDimension(document, index, next),
    change: entry('member', itemId, 'update', { changes }),
  };
}

/**
 * Deletes a main item and its intersections in every cube. The values on those intersections
 * block it (D16): the guard reads the frozen scenarios' value counts.
 */
export function deleteMainItem(
  document: AttributeModelDocument,
  dimensionId: string,
  itemId: string,
): AttributeChange<{ deletedIntersections: number }> {
  const { index, dimension } = standardDimension(document, dimensionId);
  const row = itemRow(dimension, itemId);
  const { mainItems } = dimension;
  const without = <T>(list: readonly T[]): T[] => list.filter((_, at) => at !== row);
  const valueIndex = Object.fromEntries(
    Object.entries(mainItems.valueIndex).map(([id, column]) => [
      id,
      Int32Array.from(column.filter((_, at) => at !== row)),
    ]),
  );
  const next: StandardAttributeDimension = {
    ...dimension,
    mainItems: {
      ids: without(mainItems.ids),
      codes: without(mainItems.codes),
      names: without(mainItems.names),
      sortOrders: without(mainItems.sortOrders),
      valueIndex,
    },
  };
  let deleted = 0;
  const cubes = document.cubes.map((cube) => {
    const position = cube.dimensionIds.indexOf(dimensionId);
    if (position < 0) {
      return cube;
    }
    const column = cube.intersections.members[position] as string[];
    const keep = column.map((id) => id !== itemId);
    deleted += keep.filter((kept) => !kept).length;
    if (keep.every(Boolean)) {
      return cube;
    }
    return {
      ...cube,
      intersections: {
        ids: cube.intersections.ids.filter((_, at) => keep[at]),
        members: cube.intersections.members.map((members) => members.filter((_, at) => keep[at])),
      },
    };
  });
  const removed = new Set(
    document.cubes.flatMap((cube, c) =>
      cube.intersections.ids.filter((id) => !(cubes[c]?.intersections.ids ?? []).includes(id)),
    ),
  );
  const code = mainItems.codes[row] as string;
  return {
    result: { deletedIntersections: deleted },
    document: { ...withDimension(document, index, next), cubes },
    change: entry('member', itemId, 'delete', { dimensionId, code, deletedIntersections: deleted }),
    guard: (counts) => {
      if (removed.size === 0) {
        return;
      }
      const blocking = [...counts.totalsWhere((id) => removed.has(id))].map(
        ([measureId, count]) => {
          const measure = document.measures.find((candidate) => candidate.id === measureId);
          return {
            kind: 'measure_values',
            id: measureId,
            ...(measure === undefined ? {} : { code: measure.code }),
            count,
            description: `measure ${measure?.code ?? measureId} has values on the intersections of main item ${code}`,
          };
        },
      );
      if (blocking.length > 0) {
        throw new ModelConstraintError(
          `${(blocking[0] as { description: string }).description}${blocking.length > 1 ? ` (and ${String(blocking.length - 1)} more)` : ''}`,
          blocking,
        );
      }
    },
  };
}
