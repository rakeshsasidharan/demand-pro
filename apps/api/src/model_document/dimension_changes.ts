import {
  MAX_DIMENSION_LEVELS,
  type BlockingData,
  type CreateDimension,
  type CreateLevel,
  type Dimension,
  type DimensionLevel,
  type ReorderLevels,
  type UpdateDimension,
} from '@demandpro/domain';
import { ModelConstraintError, ModelValidationError, NotFoundError } from '../model/errors';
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
 * The admin changes to dimensions and levels as pure functions over model document N
 * (design §13.4). Each returns document N+1, the API's answer and the change record; the
 * service validates and switches it. The checks that need nothing but the document run here,
 * so a blocked change answers with the same error as the PostgreSQL version.
 */

/** Members of a dimension other than its root "All". */
function nonRootMembers(dimension: DocumentDimension): number {
  return dimension.members.parentIds.filter((parentId) => parentId !== null).length;
}

/** Members whose level is `levelId`. */
function membersOnLevel(dimension: DocumentDimension, levelId: string): number {
  return dimension.members.levelIds.filter((id) => id === levelId).length;
}

/** The levels top to leaf. */
function ordered(levels: readonly DimensionLevel[]): DimensionLevel[] {
  return [...levels].sort((a, b) => a.depth - b.depth);
}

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

/**
 * Adds a level. Below the current leaf level it is always allowed (D16). Anywhere else it
 * would shift the level of existing members, so it needs a dimension without members.
 */
export function addLevel(
  model: LoadedModel,
  dimensionId: string,
  input: CreateLevel,
): DocumentChange<Dimension> {
  const { index, dimension } = standardDimension(model, dimensionId);
  const count = dimension.levels.length;
  if (count >= MAX_DIMENSION_LEVELS) {
    throw new ModelValidationError(`A dimension has at most ${MAX_DIMENSION_LEVELS} levels`);
  }
  const depth = input.depth ?? count;
  if (depth > count) {
    throw new ModelValidationError(
      `Level depth ${depth} leaves a gap: the dimension has ${count} levels`,
    );
  }
  if (depth < count) {
    const members = nonRootMembers(dimension);
    if (members > 0) {
      throw new ModelConstraintError(
        'A level can only be added below the leaf level once the dimension has members',
        [
          {
            kind: 'members',
            id: dimensionId,
            code: dimension.code,
            count: members,
            description: `dimension ${dimension.code} has ${members} members`,
          },
        ],
      );
    }
  }
  const allocated = allocateIds(model.document, 'level', 1);
  const levelId = allocated.ids[0] as string;
  const shifted = dimension.levels.map((level) =>
    level.depth >= depth ? { ...level, depth: level.depth + 1 } : level,
  );
  const next = {
    ...dimension,
    levels: ordered([...shifted, { id: levelId, name: input.name, depth }]),
  };
  return {
    result: dimensionView(next),
    document: withDimension(allocated.document, index, next),
    change: {
      entity: 'dimension_level',
      entityId: levelId,
      action: 'create',
      summary: { dimensionId, name: input.name, depth },
    },
  };
}

function levelOf(dimension: DocumentDimension, levelId: string): DimensionLevel {
  const level = dimension.levels.find((candidate) => candidate.id === levelId);
  if (level === undefined) {
    throw new NotFoundError('Level', levelId);
  }
  return level;
}

export function renameLevel(
  model: LoadedModel,
  dimensionId: string,
  levelId: string,
  name: string,
): DocumentChange<Dimension> {
  const { index, dimension } = standardDimension(model, dimensionId);
  const level = levelOf(dimension, levelId);
  if (level.name === name) {
    return unchanged(model, dimensionView(dimension));
  }
  const next = {
    ...dimension,
    levels: dimension.levels.map((candidate) =>
      candidate.id === levelId ? { ...candidate, name } : candidate,
    ),
  };
  return {
    result: dimensionView(next),
    document: withDimension(model.document, index, next),
    change: {
      entity: 'dimension_level',
      entityId: levelId,
      action: 'update',
      summary: { changes: { name: { from: level.name, to: name } } },
    },
  };
}

/** A level can be deleted while it holds no members and no measure restricts editing to it. */
export function deleteLevel(
  model: LoadedModel,
  dimensionId: string,
  levelId: string,
): DocumentChange<Dimension> {
  const { index, dimension } = standardDimension(model, dimensionId);
  const level = levelOf(dimension, levelId);
  const blocking: BlockingData[] = [];
  const memberCount = membersOnLevel(dimension, levelId);
  if (memberCount > 0) {
    blocking.push({
      kind: 'members',
      id: levelId,
      code: level.name,
      count: memberCount,
      description: `level ${level.name} has ${memberCount} members`,
    });
  }
  for (const measure of model.document.measures) {
    if (measure.editableLevels?.[dimensionId]?.includes(levelId) === true) {
      blocking.push({
        kind: 'measure',
        id: measure.id,
        code: measure.code,
        count: 1,
        description: `measure ${measure.code} can be edited at this level`,
      });
    }
  }
  if (blocking.length > 0) {
    throw new ModelConstraintError(`Level ${level.name} is still in use`, blocking);
  }
  if (dimension.levels.length === 1) {
    throw new ModelValidationError('A dimension needs at least one level');
  }
  const next = {
    ...dimension,
    levels: ordered(
      dimension.levels
        .filter((other) => other.id !== levelId)
        .map((other) => (other.depth > level.depth ? { ...other, depth: other.depth - 1 } : other)),
    ),
  };
  return {
    result: dimensionView(next),
    document: withDimension(model.document, index, next),
    change: {
      entity: 'dimension_level',
      entityId: levelId,
      action: 'delete',
      summary: { dimensionId, name: level.name, depth: level.depth },
    },
  };
}

/**
 * Puts the levels in a new top-to-leaf order as one change that permutes the depths. A member's
 * depth is its level's depth, so a level whose depth changes must have no members (D16); levels
 * that keep their depth may hold members. `validateTransition` enforces the same rule.
 */
export function reorderLevels(
  model: LoadedModel,
  dimensionId: string,
  input: ReorderLevels,
): DocumentChange<Dimension> {
  const { index, dimension } = standardDimension(model, dimensionId);
  const known = new Map(dimension.levels.map((level) => [level.id, level]));
  const sameLevels =
    input.levelIds.length === known.size &&
    new Set(input.levelIds).size === known.size &&
    input.levelIds.every((levelId) => known.has(levelId));
  if (!sameLevels) {
    throw new ModelValidationError('levelIds must list every level of the dimension exactly once');
  }
  const moved = input.levelIds
    .map((levelId, depth) => ({ level: known.get(levelId) as DimensionLevel, depth }))
    .filter(({ level, depth }) => level.depth !== depth);
  if (moved.length === 0) {
    return unchanged(model, dimensionView(dimension));
  }
  const blocking: BlockingData[] = [];
  for (const { level } of moved) {
    const count = membersOnLevel(dimension, level.id);
    if (count > 0) {
      blocking.push({
        kind: 'members',
        id: level.id,
        code: level.name,
        count,
        description: `level ${level.name} has ${count} members`,
      });
    }
  }
  if (blocking.length > 0) {
    throw new ModelConstraintError('Levels that hold members cannot change their depth', blocking);
  }
  const depthOf = new Map(input.levelIds.map((levelId, depth) => [levelId, depth]));
  const next = {
    ...dimension,
    levels: ordered(
      dimension.levels.map((level) => ({ ...level, depth: depthOf.get(level.id) as number })),
    ),
  };
  return {
    result: dimensionView(next),
    document: withDimension(model.document, index, next),
    change: {
      entity: 'dimension',
      entityId: dimensionId,
      action: 'update',
      summary: {
        levels: moved.map(({ level, depth }) => ({
          levelId: level.id,
          name: level.name,
          changes: { depth: { from: level.depth, to: depth } },
        })),
      },
    },
  };
}
