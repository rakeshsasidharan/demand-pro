import {
  type BlockingData,
  type CreateDimension,
  type Dimension,
  type UpdateDimension,
} from '@demandpro/domain';
import { ModelConstraintError } from '../model/errors';
import { allocateIds, type DocumentDimension } from './document';
import {
  diffFields,
  dimensionView,
  standardDimension,
  unchanged,
  withDimension,
  type DocumentChange,
} from './document_change';
import type { LoadedModel } from './loaded_model';
import { ROOT_CODE } from './validate_document';

/**
 * The admin changes to dimensions as pure functions over model document N
 * (design §13.4). Each returns document N+1, the API's answer and the change record; the
 * service validates and switches it. The checks that need nothing but the document run here,
 * so a blocked change answers with the same error as the PostgreSQL version.
 */

/** Creates a standard dimension with its levels and the system root member "All". */
export function createDimension(
  model: LoadedModel,
  input: CreateDimension,
): DocumentChange<Dimension> {
  const dimensionIds = allocateIds(model.document, 'dimension', 1);
  const levelIds = allocateIds(dimensionIds.document, 'level', input.levels.length);
  const memberIds = allocateIds(levelIds.document, 'member', 1);
  const dimension: DocumentDimension = {
    id: dimensionIds.ids[0] as string,
    code: input.code,
    name: input.name,
    kind: 'standard',
    levels: input.levels.map((name, depth) => ({ id: levelIds.ids[depth] as string, name, depth })),
    members: {
      ids: [memberIds.ids[0] as string],
      codes: [ROOT_CODE],
      names: ['All'],
      parentIds: [null],
      levelIds: [null],
      sortOrders: [0],
      attributes: {},
    },
  };
  const document = {
    ...memberIds.document,
    dimensions: [...memberIds.document.dimensions, dimension],
  };
  return {
    result: dimensionView(dimension),
    document,
    change: {
      entity: 'dimension',
      entityId: dimension.id,
      action: 'create',
      summary: { code: input.code, name: input.name, levels: input.levels },
    },
  };
}

export function updateDimension(
  model: LoadedModel,
  id: string,
  input: UpdateDimension,
): DocumentChange<Dimension> {
  const { index, dimension } = standardDimension(model, id);
  const code = input.code ?? dimension.code;
  const name = input.name ?? dimension.name;
  const changes = diffFields({ code: dimension.code, name: dimension.name }, { code, name });
  if (Object.keys(changes).length === 0) {
    return unchanged(model, dimensionView(dimension));
  }
  const next = { ...dimension, code, name };
  return {
    result: dimensionView(next),
    document: withDimension(model.document, index, next),
    change: { entity: 'dimension', entityId: id, action: 'update', summary: { changes } },
  };
}

/** A dimension can go once no cube or worksheet uses it; its members and levels go with it. */
export function deleteDimension(model: LoadedModel, id: string): DocumentChange<null> {
  const { dimension } = standardDimension(model, id);
  const { document } = model;
  const blocking: BlockingData[] = [];
  for (const cube of document.cubes) {
    if (cube.dimensionIds.includes(id)) {
      blocking.push({
        kind: 'cube',
        id: cube.id,
        code: cube.code,
        count: 1,
        description: `cube ${cube.code} uses this dimension`,
      });
    }
  }
  for (const worksheet of document.worksheets) {
    if (worksheet.rowDimensionIds.includes(id) || worksheet.slicerDimensionIds.includes(id)) {
      blocking.push({
        kind: 'worksheet',
        id: worksheet.id,
        count: 1,
        description: `worksheet "${worksheet.name}" uses this dimension`,
      });
    }
  }
  if (blocking.length > 0) {
    throw new ModelConstraintError(`Dimension ${dimension.code} is still in use`, blocking);
  }
  return {
    result: null,
    document: { ...document, dimensions: document.dimensions.filter((d) => d.id !== id) },
    change: {
      entity: 'dimension',
      entityId: id,
      action: 'delete',
      summary: { code: dimension.code, name: dimension.name },
    },
  };
}
