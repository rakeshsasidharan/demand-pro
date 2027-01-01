import {
  BLANK_VALUE_CODE,
  type AttributeValueView,
  type BlockingData,
  type CreateAttributeValue,
  type UpdateAttributeValue,
} from '@demandpro/domain';
import {
  DuplicateError,
  ModelConstraintError,
  ModelValidationError,
  NotFoundError,
} from '../model/errors';
import {
  allocateAttributeIds,
  type AttributeModelDocument,
  type DocumentAttribute,
  type StandardAttributeDimension,
} from './attribute_document';
import { standardDimension, type AttributeChange } from './attribute_changes';

/**
 * Changes to one attribute's value list (tech spec §4.5, D16, D27): add a value, edit its
 * description, delete it. A code never changes, the blank value `-` stays as it is, and a value
 * a main item uses cannot be deleted: the refusal lists those main items.
 */

/** The main items a refusal lists by name; the count in its first entry covers all of them. */
export const MAX_LISTED_ITEMS = 20;

export function valueView(attribute: DocumentAttribute, position: number): AttributeValueView {
  const { values } = attribute;
  return {
    id: values.ids[position] as string,
    code: values.codes[position] as string,
    description: values.descriptions[position] as string,
    sortOrder: values.sortOrders[position] as number,
  };
}

function locate(
  document: AttributeModelDocument,
  dimensionId: string,
  attributeId: string,
): {
  index: number;
  dimension: StandardAttributeDimension;
  at: number;
  attribute: DocumentAttribute;
} {
  const { index, dimension } = standardDimension(document, dimensionId);
  const at = dimension.attributes.findIndex((candidate) => candidate.id === attributeId);
  const attribute = dimension.attributes[at];
  if (attribute === undefined) {
    throw new NotFoundError('Attribute', attributeId);
  }
  return { index, dimension, at, attribute };
}

function positionOf(attribute: DocumentAttribute, valueId: string): number {
  const position = attribute.values.ids.indexOf(valueId);
  if (position < 0) {
    throw new NotFoundError('Value', valueId);
  }
  return position;
}

function withAttribute(
  document: AttributeModelDocument,
  located: { index: number; dimension: StandardAttributeDimension; at: number },
  attribute: DocumentAttribute,
  mainItems: StandardAttributeDimension['mainItems'] = located.dimension.mainItems,
): AttributeModelDocument {
  const next: StandardAttributeDimension = {
    ...located.dimension,
    attributes: located.dimension.attributes.map((existing, at) =>
      at === located.at ? attribute : existing,
    ),
    mainItems,
  };
  return {
    ...document,
    dimensions: document.dimensions.map((existing, at) => (at === located.index ? next : existing)),
  };
}

function refuseBlank(attribute: DocumentAttribute, action: string): never {
  throw new ModelValidationError(
    `The value ${BLANK_VALUE_CODE} stands for blank in attribute ${attribute.code} and cannot be ${action}`,
  );
}

/** Adds a value at the end of the list; without a description it is described by its code. */
export function createValue(
  document: AttributeModelDocument,
  dimensionId: string,
  attributeId: string,
  input: CreateAttributeValue,
): AttributeChange<AttributeValueView> {
  const located = locate(document, dimensionId, attributeId);
  const { attribute } = located;
  if (input.code === BLANK_VALUE_CODE) {
    refuseBlank(attribute, 'added again');
  }
  if (attribute.values.codes.includes(input.code)) {
    throw new DuplicateError(`value code "${input.code}" is already in use in ${attribute.code}`);
  }
  const allocated = allocateAttributeIds(document, 'value', 1);
  const { values } = attribute;
  const next: DocumentAttribute = {
    ...attribute,
    values: {
      ids: [...values.ids, allocated.ids[0] as string],
      codes: [...values.codes, input.code],
      descriptions: [...values.descriptions, input.description ?? input.code],
      sortOrders: [...values.sortOrders, Math.max(-1, ...values.sortOrders) + 1],
    },
  };
  return {
    result: valueView(next, next.values.ids.length - 1),
    document: withAttribute(allocated.document, located, next),
    change: {
      entity: 'attribute_value',
      entityId: allocated.ids[0] as string,
      action: 'create',
      summary: {
        dimensionId,
        attributeId,
        code: input.code,
        description: input.description ?? input.code,
      },
    },
  };
}

/** Changes a value's description; its code is fixed (D16). */
export function updateValue(
  document: AttributeModelDocument,
  dimensionId: string,
  attributeId: string,
  valueId: string,
  input: UpdateAttributeValue,
): AttributeChange<AttributeValueView> {
  const located = locate(document, dimensionId, attributeId);
  const { attribute } = located;
  const position = positionOf(attribute, valueId);
  if (attribute.values.codes[position] === BLANK_VALUE_CODE) {
    refuseBlank(attribute, 'edited');
  }
  const before = attribute.values.descriptions[position] as string;
  if (before === input.description) {
    return { result: valueView(attribute, position), document, change: undefined };
  }
  const next: DocumentAttribute = {
    ...attribute,
    values: {
      ...attribute.values,
      descriptions: attribute.values.descriptions.map((description, at) =>
        at === position ? input.description : description,
      ),
    },
  };
  return {
    result: valueView(next, position),
    document: withAttribute(document, located, next),
    change: {
      entity: 'attribute_value',
      entityId: valueId,
      action: 'update',
      summary: {
        dimensionId,
        attributeId,
        changes: { description: { from: before, to: input.description } },
      },
    },
  };
}

/**
 * Deletes a value no main item uses and moves the positions after it up. A value in use is
 * refused with `409 model_constraint`: the first entry counts the main items, then up to
 * {@link MAX_LISTED_ITEMS} of them are named (D16).
 */
export function deleteValue(
  document: AttributeModelDocument,
  dimensionId: string,
  attributeId: string,
  valueId: string,
): AttributeChange<null> {
  const located = locate(document, dimensionId, attributeId);
  const { attribute, dimension } = located;
  const position = positionOf(attribute, valueId);
  const code = attribute.values.codes[position] as string;
  if (code === BLANK_VALUE_CODE) {
    refuseBlank(attribute, 'deleted');
  }
  const column = dimension.mainItems.valueIndex[attributeId] as Int32Array;
  const users: number[] = [];
  column.forEach((at, row) => {
    if (at === position) {
      users.push(row);
    }
  });
  if (users.length > 0) {
    const description = `value ${code} of attribute ${attribute.code} is used by ${String(users.length)} main ${users.length === 1 ? 'item' : 'items'}`;
    const blocking: BlockingData[] = [
      { kind: 'attribute_value', id: valueId, code, count: users.length, description },
      ...users.slice(0, MAX_LISTED_ITEMS).map((row) => ({
        kind: 'main_item',
        id: dimension.mainItems.ids[row] as string,
        code: dimension.mainItems.codes[row] as string,
        count: 1,
        description: `main item ${dimension.mainItems.codes[row] as string} (${dimension.mainItems.names[row] as string}) uses it`,
      })),
    ];
    throw new ModelConstraintError(description, blocking);
  }
  const without = <T>(list: readonly T[]): T[] => list.filter((_, at) => at !== position);
  const next: DocumentAttribute = {
    ...attribute,
    values: {
      ids: without(attribute.values.ids),
      codes: without(attribute.values.codes),
      descriptions: without(attribute.values.descriptions),
      sortOrders: without(attribute.values.sortOrders),
    },
  };
  const mainItems = {
    ...dimension.mainItems,
    valueIndex: {
      ...dimension.mainItems.valueIndex,
      [attributeId]: Int32Array.from(column, (at) => (at > position ? at - 1 : at)),
    },
  };
  return {
    result: null,
    document: withAttribute(document, located, next, mainItems),
    change: {
      entity: 'attribute_value',
      entityId: valueId,
      action: 'delete',
      summary: { dimensionId, attributeId, code },
    },
  };
}
