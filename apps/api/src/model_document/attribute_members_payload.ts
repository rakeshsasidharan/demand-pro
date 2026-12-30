import type { AttributeMembersPayload } from '@demandpro/domain';
import { encodeIndexColumn, type StandardAttributeDimension } from './attribute_document';

/**
 * The compact payload of `GET /dimensions/:id/members` for a standard dimension (tech spec
 * §8.2): main items as parallel arrays and, per attribute, a base64 `Int32Array` of value
 * positions with the attribute's value list. The budget for the 50k fixture is 2 MB compressed.
 */
export function mainItemsPayload(dimension: StandardAttributeDimension): AttributeMembersPayload {
  const { mainItems } = dimension;
  return {
    dimensionId: dimension.id,
    mainItem: { ...dimension.mainItem },
    ids: mainItems.ids,
    codes: mainItems.codes,
    names: mainItems.names,
    sortOrder: mainItems.sortOrders,
    attributes: dimension.attributes.map((attribute) => ({
      id: attribute.id,
      code: attribute.code,
      name: attribute.name,
      valueIndex: encodeIndexColumn(mainItems.valueIndex[attribute.id] as Int32Array),
      values: {
        ids: attribute.values.ids,
        codes: attribute.values.codes,
        descriptions: attribute.values.descriptions,
        sortOrder: attribute.values.sortOrders,
      },
    })),
  };
}
