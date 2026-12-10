import type {
  BlockingData,
  CreateMember,
  Member,
  ReorderMembers,
  UpdateMember,
} from '@demandpro/domain';
import { loadDimension } from './dimensions';
import { ModelConstraintError, ModelValidationError, NotFoundError } from './errors';
import { diffFields, type MutationOutcome, type Tx } from './transaction';

interface MemberRow {
  id: string;
  dimension_id: string;
  code: string;
  name: string;
  parent_id: string | null;
  level_id: string | null;
  sort_order: number;
  is_leaf: boolean;
  attributes: Record<string, string | number | boolean | null> | null;
  depth: number | null;
}

const MEMBER_SELECT = `
  SELECT m.id::text, m.dimension_id::text, m.code, m.name, m.parent_id::text, m.level_id::text,
         m.sort_order, m.is_leaf, m.attributes, l.depth
    FROM member m LEFT JOIN dimension_level l ON l.id = m.level_id`;

function toMember(row: MemberRow): Member {
  return {
    id: row.id,
    dimensionId: row.dimension_id,
    code: row.code,
    name: row.name,
    ...(row.parent_id === null ? {} : { parentId: row.parent_id }),
    levelId: row.level_id ?? '',
    sortOrder: row.sort_order,
    isLeaf: row.is_leaf,
    ...(row.attributes === null ? {} : { attributes: row.attributes }),
  };
}

async function requireEditableDimension(tx: Tx, dimensionId: string): Promise<void> {
  const dimension = await loadDimension(tx, dimensionId);
  if (dimension.kind === 'time') {
    throw new ModelValidationError(
      'Time members are generated from the time configuration and cannot be edited here',
    );
  }
}

async function loadMemberRow(tx: Tx, dimensionId: string, memberId: string): Promise<MemberRow> {
  const result = await tx.query<MemberRow>(
    `${MEMBER_SELECT} WHERE m.id = $1 AND m.dimension_id = $2`,
    [memberId, dimensionId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new NotFoundError('Member', memberId);
  }
  return row;
}

async function intersectionCount(tx: Tx, memberIds: readonly string[]): Promise<number> {
  const result = await tx.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM intersection WHERE member_ids && $1::bigint[]',
    [memberIds],
  );
  return result.rows[0]?.n ?? 0;
}

async function requireNoIntersections(tx: Tx, parent: MemberRow): Promise<void> {
  const used = await intersectionCount(tx, [parent.id]);
  if (used > 0) {
    throw new ModelConstraintError(
      `Member ${parent.code} is used by intersections and cannot get children`,
      [
        {
          kind: 'intersections',
          id: parent.id,
          code: parent.code,
          count: used,
          description: `member ${parent.code} is part of ${used} intersections`,
        },
      ],
    );
  }
}

export async function createMember(
  tx: Tx,
  dimensionId: string,
  input: CreateMember,
): Promise<MutationOutcome<Member>> {
  await requireEditableDimension(tx, dimensionId);
  let parent: MemberRow;
  if (input.parentId === undefined) {
    const root = await tx.query<MemberRow>(
      `${MEMBER_SELECT} WHERE m.dimension_id = $1 AND m.parent_id IS NULL`,
      [dimensionId],
    );
    const row = root.rows[0];
    if (row === undefined) {
      throw new NotFoundError('Dimension', dimensionId);
    }
    parent = row;
  } else {
    parent = await loadMemberRow(tx, dimensionId, input.parentId);
  }
  const childDepth = (parent.depth ?? -1) + 1;
  const level = await tx.query<{ id: string }>(
    'SELECT id::text FROM dimension_level WHERE dimension_id = $1 AND depth = $2',
    [dimensionId, childDepth],
  );
  const levelId = level.rows[0]?.id;
  if (levelId === undefined) {
    throw new ModelValidationError(
      `Member ${parent.code} is at the deepest level: add a level below it first`,
    );
  }
  await requireNoIntersections(tx, parent);
  let sortOrder = input.sortOrder;
  if (sortOrder === undefined) {
    const max = await tx.query<{ next: number }>(
      'SELECT COALESCE(max(sort_order), 0) + 1 AS next FROM member WHERE parent_id = $1',
      [parent.id],
    );
    sortOrder = max.rows[0]?.next ?? 1;
  }
  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO member (dimension_id, code, name, parent_id, level_id, sort_order, attributes)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb) RETURNING id::text`,
    [
      dimensionId,
      input.code,
      input.name,
      parent.id,
      levelId,
      sortOrder,
      input.attributes === undefined ? null : JSON.stringify(input.attributes),
    ],
  );
  const id = inserted.rows[0]?.id ?? '';
  const created = await loadMemberRow(tx, dimensionId, id);
  return {
    result: toMember(created),
    changes: [
      {
        entity: 'member',
        entityId: id,
        action: 'create',
        summary: { dimensionId, code: input.code, name: input.name, parentId: parent.id },
      },
    ],
  };
}

export async function updateMember(
  tx: Tx,
  dimensionId: string,
  memberId: string,
  input: UpdateMember,
): Promise<MutationOutcome<Member>> {
  await requireEditableDimension(tx, dimensionId);
  const before = await loadMemberRow(tx, dimensionId, memberId);
  if (before.parent_id === null) {
    throw new ModelValidationError('The root member "All" cannot be changed');
  }
  let parentId = before.parent_id;
  if (input.parentId !== undefined && input.parentId !== before.parent_id) {
    const parent = await loadMemberRow(tx, dimensionId, input.parentId);
    const oldParent = await loadMemberRow(tx, dimensionId, before.parent_id);
    if (parent.depth !== oldParent.depth) {
      throw new ModelValidationError(
        `Member ${before.code} must stay on its level: choose a parent on the same level as ${oldParent.code}`,
      );
    }
    await requireNoIntersections(tx, parent);
    parentId = parent.id;
  }
  const next = {
    code: input.code ?? before.code,
    name: input.name ?? before.name,
    parentId,
    sortOrder: input.sortOrder ?? before.sort_order,
    attributes: input.attributes === undefined ? before.attributes : input.attributes,
  };
  const changes = diffFields(
    {
      code: before.code,
      name: before.name,
      parentId: before.parent_id,
      sortOrder: before.sort_order,
      attributes: before.attributes,
    },
    next,
  );
  if (Object.keys(changes).length === 0) {
    return { result: toMember(before), changes: [] };
  }
  await tx.query(
    `UPDATE member SET code = $2, name = $3, parent_id = $4, sort_order = $5, attributes = $6::jsonb
      WHERE id = $1`,
    [
      memberId,
      next.code,
      next.name,
      next.parentId,
      next.sortOrder,
      next.attributes === null ? null : JSON.stringify(next.attributes),
    ],
  );
  const after = await loadMemberRow(tx, dimensionId, memberId);
  return {
    result: toMember(after),
    changes: [
      { entity: 'member', entityId: memberId, action: 'update', summary: { dimensionId, changes } },
    ],
  };
}

/** Sets the order of all children of one parent. */
export async function reorderMembers(
  tx: Tx,
  dimensionId: string,
  input: ReorderMembers,
): Promise<MutationOutcome<{ memberIds: string[] }>> {
  await requireEditableDimension(tx, dimensionId);
  const parent = await loadMemberRow(tx, dimensionId, input.parentId);
  const children = await tx.query<{ id: string; sort_order: number }>(
    'SELECT id::text, sort_order FROM member WHERE parent_id = $1 ORDER BY sort_order, id',
    [parent.id],
  );
  const existing = new Set(children.rows.map((child) => child.id));
  const wanted = new Set(input.memberIds);
  const missing = children.rows.filter((child) => !wanted.has(child.id)).map((child) => child.id);
  const unknown = input.memberIds.filter((id) => !existing.has(id));
  if (missing.length > 0 || unknown.length > 0) {
    throw new ModelValidationError(
      `memberIds must list every child of ${parent.code} exactly once`,
      { missing, unknown },
    );
  }
  const unchanged = children.rows.every((child, index) => child.id === input.memberIds[index]);
  if (unchanged) {
    return { result: { memberIds: input.memberIds }, changes: [] };
  }
  await tx.query(
    `UPDATE member SET sort_order = ordered.position
       FROM unnest($1::bigint[]) WITH ORDINALITY AS ordered(id, position)
      WHERE member.id = ordered.id`,
    [input.memberIds],
  );
  return {
    result: { memberIds: input.memberIds },
    changes: [
      {
        entity: 'member',
        entityId: parent.id,
        action: 'update',
        summary: { dimensionId, reordered: input.memberIds.length, parentId: parent.id },
      },
    ],
  };
}

/**
 * Deletes a member (D16): blocked while it, or a descendant, has values. Without `cascade` a
 * member with children is also blocked. Intersections of the deleted leaves that hold no
 * values are removed with them.
 */
export async function deleteMember(
  tx: Tx,
  dimensionId: string,
  memberId: string,
  cascade: boolean,
): Promise<MutationOutcome<{ deletedMembers: number; deletedIntersections: number }>> {
  await requireEditableDimension(tx, dimensionId);
  const member = await loadMemberRow(tx, dimensionId, memberId);
  if (member.parent_id === null) {
    throw new ModelValidationError('The root member "All" cannot be deleted');
  }
  const subtree = await tx.query<{ id: string }>(
    `WITH RECURSIVE subtree AS (
       SELECT id FROM member WHERE id = $1
       UNION ALL
       SELECT c.id FROM member c JOIN subtree s ON c.parent_id = s.id
     ) SELECT id::text FROM subtree`,
    [memberId],
  );
  const ids = subtree.rows.map((row) => row.id);
  const descendants = ids.length - 1;
  if (descendants > 0 && !cascade) {
    throw new ModelConstraintError(`Member ${member.code} has children`, [
      {
        kind: 'children',
        id: memberId,
        code: member.code,
        count: descendants,
        description: `member ${member.code} has ${descendants} descendants; delete them too with cascade=true`,
      },
    ]);
  }
  const values = await tx.query<{ id: string; code: string; n: string }>(
    `SELECT m.id::text, m.code, count(*)::text AS n
       FROM planning_value pv
       JOIN intersection i ON i.id = pv.intersection_id
       JOIN measure m ON m.id = pv.measure_id
      WHERE i.member_ids && $1::bigint[]
      GROUP BY m.id, m.code ORDER BY m.id`,
    [ids],
  );
  if (values.rows.length > 0) {
    const blocking: BlockingData[] = values.rows.map((row) => ({
      kind: 'measure_values',
      id: row.id,
      code: row.code,
      count: Number(row.n),
      description: `measure ${row.code} has ${Number(row.n).toLocaleString('en-US')} values under ${member.code}`,
    }));
    throw new ModelConstraintError(`Member ${member.code} has values`, blocking);
  }
  const removedIntersections = await tx.query(
    'DELETE FROM intersection WHERE member_ids && $1::bigint[]',
    [ids],
  );
  await tx.query('DELETE FROM member WHERE id = ANY ($1::bigint[])', [ids]);
  const deletedIntersections = removedIntersections.rowCount ?? 0;
  return {
    result: { deletedMembers: ids.length, deletedIntersections },
    changes: [
      {
        entity: 'member',
        entityId: memberId,
        action: 'delete',
        summary: {
          dimensionId,
          code: member.code,
          name: member.name,
          deletedMembers: ids.length,
          deletedIntersections,
        },
      },
    ],
  };
}
