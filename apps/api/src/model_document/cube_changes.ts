import {
  MAX_GENERATED_INTERSECTIONS,
  type BlockingData,
  type CreateCube,
  type GenerateIntersections,
  type UpdateCube,
} from '@demandpro/domain';
import type { ValueCounts } from '../event_log/value_counts';
import type { CubeView, GenerateIntersectionsResult } from '../model/service_types';
import { ModelConstraintError, ModelValidationError, NotFoundError } from '../model/errors';
import { allocateIds, type DocumentCube, type ModelDocument } from './document';
import { diffFields, unchanged, type DocumentChange } from './document_change';
import type { LoadedModel } from './loaded_model';
import { measuresBrokenByDimensions } from './measure_changes';

/**
 * The admin changes to cubes and their intersections over the model document. Intersections
 * store one member per dimension in cube order, so a cube's dimension set is fixed once it has
 * intersections (D16).
 */

function cubeIndex(model: LoadedModel, id: string): number {
  const index = model.cubeById.get(id);
  if (index === undefined) {
    throw new NotFoundError('Cube', id);
  }
  return index;
}

function view(cube: DocumentCube): CubeView {
  return { id: cube.id, code: cube.code, name: cube.name, dimensionIds: [...cube.dimensionIds] };
}

/** Every id names a standard dimension of the document, in either format (D14: never time). */
export function requireStandardDimensions(
  document: { readonly dimensions: readonly { readonly id: string; readonly kind: string }[] },
  dimensionIds: readonly string[],
): void {
  const kinds = new Map(document.dimensions.map((d) => [d.id, d.kind]));
  dimensionIds.forEach((id, index) => {
    const kind = kinds.get(id);
    if (kind === undefined) {
      throw new ModelValidationError(`dimensionIds[${index}]: dimension "${id}" does not exist`);
    }
    if (kind === 'time') {
      throw new ModelValidationError(
        `dimensionIds[${index}]: time is implicit in every cube and cannot be listed (D14)`,
      );
    }
  });
}

function withCubes(document: ModelDocument, cubes: DocumentCube[]): ModelDocument {
  return { ...document, cubes };
}

export function createCube(model: LoadedModel, input: CreateCube): DocumentChange<CubeView> {
  requireStandardDimensions(model.document, input.dimensionIds);
  const allocated = allocateIds(model.document, 'cube', 1);
  const id = allocated.ids[0] as string;
  const cube: DocumentCube = {
    id,
    code: input.code,
    name: input.name,
    dimensionIds: [...input.dimensionIds],
    intersections: { ids: [], members: input.dimensionIds.map(() => []) },
  };
  return {
    result: view(cube),
    document: withCubes(allocated.document, [...model.document.cubes, cube]),
    change: {
      entity: 'cube',
      entityId: id,
      action: 'create',
      summary: { code: input.code, name: input.name, dimensionIds: input.dimensionIds },
    },
  };
}

export function updateCube(
  model: LoadedModel,
  id: string,
  input: UpdateCube,
): DocumentChange<CubeView> {
  const index = cubeIndex(model, id);
  const before = model.document.cubes[index] as DocumentCube;
  const dimensionIds = input.dimensionIds ?? before.dimensionIds;
  const dimensionsChanged = dimensionIds.join('|') !== before.dimensionIds.join('|');
  const intersections = before.intersections.ids.length;
  // A cube without intersections holds no values, so its dimension checks need no counts.
  if (dimensionsChanged && intersections === 0) {
    requireStandardDimensions(model.document, dimensionIds);
    const broken = measuresBrokenByDimensions(model.document, id, dimensionIds);
    if (broken.length > 0) {
      throw new ModelConstraintError(
        `Measures of cube ${before.code} depend on its current dimensions`,
        broken,
      );
    }
  }
  const next: DocumentCube = {
    ...before,
    code: input.code ?? before.code,
    name: input.name ?? before.name,
    dimensionIds: [...dimensionIds],
    intersections: dimensionsChanged
      ? { ids: [], members: dimensionIds.map(() => []) }
      : before.intersections,
  };
  const changes = diffFields(
    { code: before.code, name: before.name, dimensionIds: before.dimensionIds },
    { code: next.code, name: next.name, dimensionIds: next.dimensionIds },
  );
  if (Object.keys(changes).length === 0) {
    return unchanged(model, view(before));
  }
  const measures = model.document.measures
    .filter((measure) => measure.cubeId === id)
    .sort((a, b) => Number(a.id) - Number(b.id));
  return {
    result: view(next),
    document: withCubes(
      model.document,
      model.document.cubes.map((cube, at) => (at === index ? next : cube)),
    ),
    change: { entity: 'cube', entityId: id, action: 'update', summary: { changes } },
    ...(dimensionsChanged && intersections > 0
      ? { guard: dimensionChangeGuard(before, dimensionIds, measures) }
      : {}),
  };
}

/**
 * The D16 answer to a dimension change on a cube that has intersections: they name one member
 * per dimension, so the change is refused, listing the intersections and the measures' values.
 */
export function dimensionChangeGuard(
  before: DocumentCube,
  dimensionIds: readonly string[],
  measures: readonly { readonly id: string; readonly code: string }[],
): (counts: ValueCounts) => void {
  const intersections = before.intersections.ids.length;
  return (counts) => {
    const totals = counts.totals();
    const blocking: BlockingData[] = [
      {
        kind: 'intersections',
        id: before.id,
        code: before.code,
        count: intersections,
        description: `cube ${before.code} has ${intersections.toLocaleString('en-US')} intersections`,
      },
    ];
    for (const measure of measures) {
      const values = totals.get(measure.id) ?? 0;
      if (values > 0) {
        blocking.push({
          kind: 'measure_values',
          id: measure.id,
          code: measure.code,
          count: values,
          description: `measure ${measure.code} has ${values.toLocaleString('en-US')} values`,
        });
      }
    }
    const removed = before.dimensionIds.filter((d) => !dimensionIds.includes(d));
    throw new ModelConstraintError(
      removed.length > 0
        ? `A dimension cannot be removed from cube ${before.code} while it has data`
        : `The dimensions of cube ${before.code} cannot change while it has data`,
      blocking,
    );
  };
}

/** A cube with measures cannot be deleted: `409 model_constraint` names them. */
export function requireNoMeasures(
  cube: DocumentCube,
  measures: readonly { readonly id: string; readonly code: string; readonly cubeId: string }[],
): void {
  const owned = measures
    .filter((measure) => measure.cubeId === cube.id)
    .sort((a, b) => Number(a.id) - Number(b.id));
  if (owned.length > 0) {
    throw new ModelConstraintError(
      `Cube ${cube.code} still has measures`,
      owned.map((measure) => ({
        kind: 'measure',
        id: measure.id,
        code: measure.code,
        count: 1,
        description: `measure ${measure.code} belongs to this cube`,
      })),
    );
  }
}

/** A cube can be deleted while it has no measures; its (value-less) intersections go with it. */
export function deleteCube(model: LoadedModel, id: string): DocumentChange<null> {
  const index = cubeIndex(model, id);
  const cube = model.document.cubes[index] as DocumentCube;
  requireNoMeasures(cube, model.document.measures);
  return {
    result: null,
    document: withCubes(
      model.document,
      model.document.cubes.filter((_, at) => at !== index),
    ),
    change: {
      entity: 'cube',
      entityId: id,
      action: 'delete',
      summary: { code: cube.code, name: cube.name },
    },
  };
}

/** The leaves (members without children, never the root) under the selected members. */
function leavesUnder(model: LoadedModel, dimensionIndex: number, selected: string[]): string[] {
  const dimension = model.document.dimensions[dimensionIndex];
  const indexed = model.dimensions[dimensionIndex];
  if (dimension === undefined || indexed === undefined) {
    return [];
  }
  const { members } = dimension;
  const children = new Map<string, string[]>();
  members.parentIds.forEach((parentId, row) => {
    if (parentId !== null) {
      const list = children.get(parentId) ?? [];
      list.push(members.ids[row] as string);
      children.set(parentId, list);
    }
  });
  const leaves = new Set<string>();
  const stack = [...selected];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const below = children.get(id);
    if (below === undefined) {
      const row = indexed.rowById.get(id);
      if (row !== undefined && members.parentIds[row] !== null) {
        leaves.add(id);
      }
    } else {
      stack.push(...below);
    }
  }
  return [...leaves].sort((a, b) => Number(a) - Number(b));
}

/** Creates every combination of the selected members' leaves (D17); existing ones are kept. */
export function generateIntersections(
  model: LoadedModel,
  cubeId: string,
  input: GenerateIntersections,
): DocumentChange<GenerateIntersectionsResult> {
  const index = cubeIndex(model, cubeId);
  const cube = model.document.cubes[index] as DocumentCube;
  if (input.selections.length !== cube.dimensionIds.length) {
    throw new ModelValidationError(
      `selections needs one list per cube dimension (${cube.dimensionIds.length}), got ${input.selections.length}`,
    );
  }

  let combinations = 1;
  const leaves: string[][] = [];
  for (const [position, dimensionId] of cube.dimensionIds.entries()) {
    const selected = [...new Set(input.selections[position] ?? [])];
    const dimensionIndex = model.dimensionIndexById.get(dimensionId) as number;
    const rows = model.dimensions[dimensionIndex]?.rowById;
    if (!selected.every((id) => rows?.has(id) === true)) {
      throw new ModelValidationError(
        `selections[${position}]: every member must belong to dimension "${dimensionId}"`,
      );
    }
    const found = leavesUnder(model, dimensionIndex, selected);
    leaves.push(found);
    combinations *= found.length;
    if (combinations > MAX_GENERATED_INTERSECTIONS) {
      throw new ModelValidationError(
        `The selection describes more than ${MAX_GENERATED_INTERSECTIONS.toLocaleString('en-US')} combinations: select fewer members`,
      );
    }
  }

  const existing = new Set<string>();
  const { ids, members } = cube.intersections;
  for (let row = 0; row < ids.length; row += 1) {
    existing.add(members.map((column) => column[row]).join('|'));
  }
  const fresh: string[][] = [];
  if (combinations > 0) {
    const tuple: string[] = [];
    const walk = (position: number): void => {
      if (position === leaves.length) {
        if (!existing.has(tuple.join('|'))) {
          fresh.push([...tuple]);
        }
        return;
      }
      for (const id of leaves[position] as string[]) {
        tuple[position] = id;
        walk(position + 1);
      }
    };
    walk(0);
  }
  const created = fresh.length;
  const result = { combinations, created, alreadyExisting: combinations - created };
  if (created === 0) {
    return unchanged(model, result);
  }
  const allocated = allocateIds(model.document, 'intersection', created);
  const next: DocumentCube = {
    ...cube,
    intersections: {
      ids: [...ids, ...allocated.ids],
      members: members.map((column, position) => [
        ...column,
        ...fresh.map((tuple) => tuple[position] as string),
      ]),
    },
  };
  return {
    result,
    document: withCubes(
      allocated.document,
      allocated.document.cubes.map((existingCube, at) => (at === index ? next : existingCube)),
    ),
    change: {
      entity: 'intersection',
      entityId: cubeId,
      action: 'generate',
      summary: { cubeId, ...result },
    },
  };
}
