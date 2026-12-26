import type {
  AttributeValue,
  BlockingData,
  CreateMember,
  Member,
  ReorderMembers,
  UpdateMember,
} from '@demandpro/domain';
import { ModelConstraintError, ModelValidationError, NotFoundError } from '../model/errors';
import {
  allocateIds,
  memberAttributes,
  type DocumentDimension,
  type MemberColumns,
} from './document';
import {
  diffFields,
  memberView,
  standardDimension,
  unchanged,
  withDimension,
  type DocumentChange,
} from './document_change';
import type { LoadedModel } from './loaded_model';

/**
 * The admin changes to members as pure functions over model document N (design §13.4), with
 * the D16 guards of the PostgreSQL version. Deleting a member reads the value counts of the
 * frozen scenarios through its guard; every other check needs only the document.
 */

const TIME_MEMBERS =
  'Time members are generated from the time configuration and cannot be edited here';

/** The row of a member in its dimension's columns, or a 404 as today. */
function rowOf(model: LoadedModel, dimensionIndex: number, memberId: string): number {
  const row = model.dimensions[dimensionIndex]?.rowById.get(memberId);
  if (row === undefined) {
    throw new NotFoundError('Member', memberId);
  }
  return row;
}

/** The depth of a member: its level's depth, and -1 for the root, which sits above level 0. */
function depthOf(model: LoadedModel, dimensionIndex: number, row: number): number {
  const levelId = model.document.dimensions[dimensionIndex]?.members.levelIds[row] ?? null;
  return levelId === null
    ? -1
    : (model.dimensions[dimensionIndex]?.depthByLevel.get(levelId) ?? -1);
}

/** How many intersections, over every cube, name one of `memberIds`. */
function intersectionCount(model: LoadedModel, memberIds: ReadonlySet<string>): number {
  let count = 0;
  for (const cube of model.document.cubes) {
    const { ids, members } = cube.intersections;
    for (let row = 0; row < ids.length; row += 1) {
      if (members.some((column) => memberIds.has(column[row] as string))) {
        count += 1;
      }
    }
  }
  return count;
}

/** A member used by intersections is a leaf of a cube, so it cannot get children. */
function requireNoIntersections(model: LoadedModel, id: string, code: string): void {
  const used = intersectionCount(model, new Set([id]));
  if (used > 0) {
    throw new ModelConstraintError(
      `Member ${code} is used by intersections and cannot get children`,
      [
        {
          kind: 'intersections',
          id,
          code,
          count: used,
          description: `member ${code} is part of ${used} intersections`,
        },
      ],
    );
  }
}

/** A copy of the columns, so a change never touches document N. */
export function copyColumns(columns: MemberColumns): MemberColumns {
  return {
    ...columns,
    ids: [...columns.ids],
    codes: [...columns.codes],
    names: [...columns.names],
    parentIds: [...columns.parentIds],
    levelIds: [...columns.levelIds],
    sortOrders: [...columns.sortOrders],
    attributes: Object.fromEntries(
      Object.entries(columns.attributes).map(([name, column]) => [name, [...column]]),
    ),
  };
}

/**
 * Sets a member's attributes in the columns: names it does not have become `null`, new names get
 * a column, and a column no member uses any more is dropped.
 */
export function setAttributes(
  columns: MemberColumns,
  row: number,
  attributes: Readonly<Record<string, AttributeValue>> | null | undefined,
): void {
  const size = columns.ids.length;
  for (const [name, value] of Object.entries(attributes ?? {})) {
    const column = (columns.attributes[name] ??= new Array<AttributeValue>(size).fill(null));
    column[row] = value;
  }
  for (const [name, column] of Object.entries(columns.attributes)) {
    if (attributes?.[name] === undefined) {
      column[row] = null;
    }
    if (column.every((value) => value === null)) {
      delete columns.attributes[name];
    }
  }
}

function editableDimension(
  model: LoadedModel,
  dimensionId: string,
): { index: number; dimension: DocumentDimension } {
  return standardDimension(model, dimensionId, TIME_MEMBERS);
}

export function createMember(
  model: LoadedModel,
  dimensionId: string,
  input: CreateMember,
): DocumentChange<Member> {
  const { index, dimension } = editableDimension(model, dimensionId);
  const parentRow =
    input.parentId === undefined
      ? (model.dimensions[index]?.rootRow ?? -1)
      : rowOf(model, index, input.parentId);
  if (parentRow < 0) {
    throw new NotFoundError('Dimension', dimensionId);
  }
  const parentId = dimension.members.ids[parentRow] as string;
  const parentCode = dimension.members.codes[parentRow] as string;
  const childDepth = depthOf(model, index, parentRow) + 1;
  const level = dimension.levels.find((candidate) => candidate.depth === childDepth);
  if (level === undefined) {
    throw new ModelValidationError(
      `Member ${parentCode} is at the deepest level: add a level below it first`,
    );
  }
  requireNoIntersections(model, parentId, parentCode);
  let sortOrder = input.sortOrder;
  if (sortOrder === undefined) {
    let max = 0;
    dimension.members.parentIds.forEach((candidate, row) => {
      if (candidate === parentId) {
        max = Math.max(max, dimension.members.sortOrders[row] as number);
      }
    });
    sortOrder = max + 1;
  }
  const allocated = allocateIds(model.document, 'member', 1);
  const id = allocated.ids[0] as string;
  const columns = copyColumns(dimension.members);
  const row = columns.ids.length;
  columns.ids.push(id);
  columns.codes.push(input.code);
  columns.names.push(input.name);
  columns.parentIds.push(parentId);
  columns.levelIds.push(level.id);
  columns.sortOrders.push(sortOrder);
  for (const column of Object.values(columns.attributes)) {
    column.push(null);
  }
  setAttributes(columns, row, input.attributes);
  const next = { ...dimension, members: columns };
  return {
    result: memberView(next, row),
    document: withDimension(allocated.document, index, next),
    change: {
      entity: 'member',
      entityId: id,
      action: 'create',
      summary: { dimensionId, code: input.code, name: input.name, parentId },
    },
  };
}

export function updateMember(
  model: LoadedModel,
  dimensionId: string,
  memberId: string,
  input: UpdateMember,
): DocumentChange<Member> {
  const { index, dimension } = editableDimension(model, dimensionId);
  const row = rowOf(model, index, memberId);
  const { members } = dimension;
  const code = members.codes[row] as string;
  const oldParentId = members.parentIds[row] ?? null;
  if (oldParentId === null) {
    throw new ModelValidationError('The root member "All" cannot be changed');
  }
  let parentId = oldParentId;
  if (input.parentId !== undefined && input.parentId !== oldParentId) {
    const parentRow = rowOf(model, index, input.parentId);
    const oldParentRow = rowOf(model, index, oldParentId);
    if (depthOf(model, index, parentRow) !== depthOf(model, index, oldParentRow)) {
      throw new ModelValidationError(
        `Member ${code} must stay on its level: choose a parent on the same level as ${members.codes[oldParentRow] as string}`,
      );
    }
    requireNoIntersections(model, input.parentId, members.codes[parentRow] as string);
    parentId = input.parentId;
  }
  const beforeAttributes = memberAttributes(members, row) ?? null;
  const next = {
    code: input.code ?? code,
    name: input.name ?? (members.names[row] as string),
    parentId,
    sortOrder: input.sortOrder ?? (members.sortOrders[row] as number),
    attributes: input.attributes === undefined ? beforeAttributes : input.attributes,
  };
  const changes = diffFields(
    {
      code,
      name: members.names[row],
      parentId: oldParentId,
      sortOrder: members.sortOrders[row],
      attributes: beforeAttributes,
    },
    next,
  );
  if (Object.keys(changes).length === 0) {
    return unchanged(model, memberView(dimension, row));
  }
  const columns = copyColumns(members);
  columns.codes[row] = next.code;
  columns.names[row] = next.name;
  columns.parentIds[row] = next.parentId;
  columns.sortOrders[row] = next.sortOrder;
  setAttributes(columns, row, next.attributes);
  const changed = { ...dimension, members: columns };
  return {
    result: memberView(changed, row),
    document: withDimension(model.document, index, changed),
    change: {
      entity: 'member',
      entityId: memberId,
      action: 'update',
      summary: { dimensionId, changes },
    },
  };
}

/** Sets the order of all children of one parent. */
export function reorderMembers(
  model: LoadedModel,
  dimensionId: string,
  input: ReorderMembers,
): DocumentChange<{ memberIds: string[] }> {
  const { index, dimension } = editableDimension(model, dimensionId);
  const parentRow = rowOf(model, index, input.parentId);
  const { members } = dimension;
  const children = members.ids
    .map((id, row) => ({ id, row, sortOrder: members.sortOrders[row] as number }))
    .filter(({ row }) => members.parentIds[row] === input.parentId)
    .sort((a, b) => a.sortOrder - b.sortOrder || Number(a.id) - Number(b.id));
  const existing = new Set(children.map((child) => child.id));
  const wanted = new Set(input.memberIds);
  const missing = children.filter((child) => !wanted.has(child.id)).map((child) => child.id);
  const unknown = input.memberIds.filter((id) => !existing.has(id));
  if (missing.length > 0 || unknown.length > 0) {
    throw new ModelValidationError(
      `memberIds must list every child of ${members.codes[parentRow] as string} exactly once`,
      { missing, unknown },
    );
  }
  const result = { memberIds: input.memberIds };
  if (children.every((child, position) => child.id === input.memberIds[position])) {
    return unchanged(model, result);
  }
  const columns = copyColumns(members);
  const rows = model.dimensions[index]?.rowById as ReadonlyMap<string, number>;
  input.memberIds.forEach((id, position) => {
    columns.sortOrders[rows.get(id) as number] = position + 1;
  });
  return {
    result,
    document: withDimension(model.document, index, { ...dimension, members: columns }),
    change: {
      entity: 'member',
      entityId: input.parentId,
      action: 'update',
      summary: { dimensionId, reordered: input.memberIds.length, parentId: input.parentId },
    },
  };
}

/**
 * Deletes a member (D16): blocked while it, or a descendant, has values. Without `cascade` a
 * member with children is also blocked. Intersections of the deleted leaves, which then hold no
 * values, go with them.
 */
export function deleteMember(
  model: LoadedModel,
  dimensionId: string,
  memberId: string,
  cascade: boolean,
): DocumentChange<{ deletedMembers: number; deletedIntersections: number }> {
  const { index, dimension } = editableDimension(model, dimensionId);
  const row = rowOf(model, index, memberId);
  const { members } = dimension;
  const code = members.codes[row] as string;
  if (members.parentIds[row] === null) {
    throw new ModelValidationError('The root member "All" cannot be deleted');
  }
  const subtree = new Set([memberId]);
  for (let grew = true; grew;) {
    grew = false;
    members.ids.forEach((id, candidate) => {
      const parentId = members.parentIds[candidate] ?? null;
      if (parentId !== null && subtree.has(parentId) && !subtree.has(id)) {
        subtree.add(id);
        grew = true;
      }
    });
  }
  const descendants = subtree.size - 1;
  if (descendants > 0 && !cascade) {
    throw new ModelConstraintError(`Member ${code} has children`, [
      {
        kind: 'children',
        id: memberId,
        code,
        count: descendants,
        description: `member ${code} has ${descendants} descendants; delete them too with cascade=true`,
      },
    ]);
  }

  const removedIntersections = new Set<string>();
  let document = model.document;
  const cubes = document.cubes.map((cube) => {
    const { ids, members: columns } = cube.intersections;
    const keep: number[] = [];
    for (let at = 0; at < ids.length; at += 1) {
      if (columns.some((column) => subtree.has(column[at] as string))) {
        removedIntersections.add(ids[at] as string);
      } else {
        keep.push(at);
      }
    }
    if (keep.length === ids.length) {
      return cube;
    }
    return {
      ...cube,
      intersections: {
        ids: keep.map((at) => ids[at] as string),
        members: columns.map((column) => keep.map((at) => column[at] as string)),
      },
    };
  });
  document = { ...document, cubes };

  const keepRows = members.ids.flatMap((id, at) => (subtree.has(id) ? [] : [at]));
  const pick = <V>(column: readonly V[]): V[] => keepRows.map((at) => column[at] as V);
  const columns: MemberColumns = {
    ...members,
    ids: pick(members.ids),
    codes: pick(members.codes),
    names: pick(members.names),
    parentIds: pick(members.parentIds),
    levelIds: pick(members.levelIds),
    sortOrders: pick(members.sortOrders),
    attributes: Object.fromEntries(
      Object.entries(members.attributes)
        .map(([name, column]) => [name, pick(column)] as const)
        .filter(([, column]) => column.some((value) => value !== null)),
    ),
    ...(members.startDates === undefined ? {} : { startDates: pick(members.startDates) }),
    ...(members.endDates === undefined ? {} : { endDates: pick(members.endDates) }),
    ...(members.statuses === undefined ? {} : { statuses: pick(members.statuses) }),
  };
  document = withDimension(document, index, { ...dimension, members: columns });

  const deletedIntersections = removedIntersections.size;
  const measureCodes = new Map(model.document.measures.map((m) => [m.id, m.code]));
  return {
    result: { deletedMembers: subtree.size, deletedIntersections },
    document,
    change: {
      entity: 'member',
      entityId: memberId,
      action: 'delete',
      summary: {
        dimensionId,
        code,
        name: members.names[row],
        deletedMembers: subtree.size,
        deletedIntersections,
      },
    },
    guard: (counts) => {
      if (removedIntersections.size === 0) {
        return;
      }
      const perMeasure = counts.totalsWhere((id) => removedIntersections.has(id));
      const blocking: BlockingData[] = [...perMeasure]
        .filter(([, count]) => count > 0)
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([measureId, count]) => {
          const measureCode = measureCodes.get(measureId) ?? measureId;
          return {
            kind: 'measure_values',
            id: measureId,
            code: measureCode,
            count,
            description: `measure ${measureCode} has ${count.toLocaleString('en-US')} values under ${code}`,
          };
        });
      if (blocking.length > 0) {
        throw new ModelConstraintError(`Member ${code} has values`, blocking);
      }
    },
  };
}
