import type {
  BlockingData,
  CreateDimension,
  CreateLevel,
  Dimension,
  ReorderLevels,
  UpdateDimension,
} from '@demandpro/domain';
import { MAX_DIMENSION_LEVELS } from '@demandpro/domain';
import { ModelConstraintError, ModelValidationError, NotFoundError } from './errors';
import { diffFields, type MutationOutcome, type Tx } from './transaction';

interface DimensionRow {
  id: string;
  code: string;
  name: string;
  kind: 'standard' | 'time';
}

interface LevelRow {
  id: string;
  name: string;
  depth: number;
}

export async function loadDimension(tx: Tx, id: string): Promise<Dimension> {
  const dimension = await tx.query<DimensionRow>(
    'SELECT id::text, code, name, kind FROM dimension WHERE id = $1',
    [id],
  );
  const row = dimension.rows[0];
  if (row === undefined) {
    throw new NotFoundError('Dimension', id);
  }
  const levels = await tx.query<LevelRow>(
    'SELECT id::text, name, depth FROM dimension_level WHERE dimension_id = $1 ORDER BY depth',
    [id],
  );
  return { ...row, levels: levels.rows };
}

async function loadStandardDimension(tx: Tx, id: string): Promise<Dimension> {
  const dimension = await loadDimension(tx, id);
  if (dimension.kind === 'time') {
    throw new ModelValidationError(
      'The time dimension is generated from the time configuration and cannot be edited here',
    );
  }
  return dimension;
}

/** Creates a standard dimension with its levels and the system root member "All". */
export async function createDimension(
  tx: Tx,
  input: CreateDimension,
): Promise<MutationOutcome<Dimension>> {
  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO dimension (code, name, kind) VALUES ($1, $2, 'standard') RETURNING id::text`,
    [input.code, input.name],
  );
  const id = inserted.rows[0]?.id;
  if (id === undefined) {
    throw new Error('the dimension was not created');
  }
  for (const [depth, name] of input.levels.entries()) {
    await tx.query('INSERT INTO dimension_level (dimension_id, name, depth) VALUES ($1, $2, $3)', [
      id,
      name,
      depth,
    ]);
  }
  await tx.query(`INSERT INTO member (dimension_id, code, name) VALUES ($1, 'ALL', 'All')`, [id]);
  const dimension = await loadDimension(tx, id);
  return {
    result: dimension,
    changes: [
      {
        entity: 'dimension',
        entityId: id,
        action: 'create',
        summary: { code: input.code, name: input.name, levels: input.levels },
      },
    ],
  };
}

export async function updateDimension(
  tx: Tx,
  id: string,
  input: UpdateDimension,
): Promise<MutationOutcome<Dimension>> {
  const before = await loadStandardDimension(tx, id);
  const code = input.code ?? before.code;
  const name = input.name ?? before.name;
  const changes = diffFields({ code: before.code, name: before.name }, { code, name });
  if (Object.keys(changes).length === 0) {
    return { result: before, changes: [] };
  }
  await tx.query('UPDATE dimension SET code = $2, name = $3 WHERE id = $1', [id, code, name]);
  return {
    result: { ...before, code, name },
    changes: [{ entity: 'dimension', entityId: id, action: 'update', summary: { changes } }],
  };
}

/** A dimension can go once no cube or worksheet uses it; its members and levels go with it. */
export async function deleteDimension(tx: Tx, id: string): Promise<MutationOutcome<null>> {
  const dimension = await loadStandardDimension(tx, id);
  const blocking: BlockingData[] = [];
  const cubes = await tx.query<{ id: string; code: string }>(
    `SELECT c.id::text, c.code FROM cube c JOIN cube_dimension cd ON cd.cube_id = c.id
      WHERE cd.dimension_id = $1 ORDER BY c.id`,
    [id],
  );
  for (const cube of cubes.rows) {
    blocking.push({
      kind: 'cube',
      id: cube.id,
      code: cube.code,
      count: 1,
      description: `cube ${cube.code} uses this dimension`,
    });
  }
  const worksheets = await tx.query<{ id: string; name: string }>(
    `SELECT id::text, name FROM worksheet
      WHERE $1::bigint = ANY (row_dimension_ids) OR $1::bigint = ANY (slicer_dimension_ids) ORDER BY id`,
    [id],
  );
  for (const worksheet of worksheets.rows) {
    blocking.push({
      kind: 'worksheet',
      id: worksheet.id,
      count: 1,
      description: `worksheet "${worksheet.name}" uses this dimension`,
    });
  }
  if (blocking.length > 0) {
    throw new ModelConstraintError(`Dimension ${dimension.code} is still in use`, blocking);
  }
  await tx.query('DELETE FROM member WHERE dimension_id = $1', [id]);
  await tx.query('DELETE FROM dimension_level WHERE dimension_id = $1', [id]);
  await tx.query('DELETE FROM dimension WHERE id = $1', [id]);
  return {
    result: null,
    changes: [
      {
        entity: 'dimension',
        entityId: id,
        action: 'delete',
        summary: { code: dimension.code, name: dimension.name },
      },
    ],
  };
}

async function countNonRootMembers(tx: Tx, dimensionId: string): Promise<number> {
  const result = await tx.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM member WHERE dimension_id = $1 AND parent_id IS NOT NULL',
    [dimensionId],
  );
  return result.rows[0]?.n ?? 0;
}

/**
 * Adds a level. Below the current leaf level it is always allowed (D16). Anywhere else it
 * would shift the level of existing members, so it needs a dimension without members.
 */
export async function addLevel(
  tx: Tx,
  dimensionId: string,
  input: CreateLevel,
): Promise<MutationOutcome<Dimension>> {
  const dimension = await loadStandardDimension(tx, dimensionId);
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
    const members = await countNonRootMembers(tx, dimensionId);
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
    // Move the levels at and below the new depth down one, deepest first so no two share a depth.
    for (const level of [...dimension.levels].reverse()) {
      if (level.depth >= depth) {
        await tx.query('UPDATE dimension_level SET depth = depth + 1 WHERE id = $1', [level.id]);
      }
    }
  }
  const inserted = await tx.query<{ id: string }>(
    'INSERT INTO dimension_level (dimension_id, name, depth) VALUES ($1, $2, $3) RETURNING id::text',
    [dimensionId, input.name, depth],
  );
  return {
    result: await loadDimension(tx, dimensionId),
    changes: [
      {
        entity: 'dimension_level',
        entityId: inserted.rows[0]?.id ?? null,
        action: 'create',
        summary: { dimensionId, name: input.name, depth },
      },
    ],
  };
}

async function loadLevel(tx: Tx, dimensionId: string, levelId: string): Promise<LevelRow> {
  const level = await tx.query<LevelRow>(
    'SELECT id::text, name, depth FROM dimension_level WHERE id = $1 AND dimension_id = $2',
    [levelId, dimensionId],
  );
  const row = level.rows[0];
  if (row === undefined) {
    throw new NotFoundError('Level', levelId);
  }
  return row;
}

export async function renameLevel(
  tx: Tx,
  dimensionId: string,
  levelId: string,
  name: string,
): Promise<MutationOutcome<Dimension>> {
  await loadStandardDimension(tx, dimensionId);
  const level = await loadLevel(tx, dimensionId, levelId);
  if (level.name === name) {
    return { result: await loadDimension(tx, dimensionId), changes: [] };
  }
  await tx.query('UPDATE dimension_level SET name = $2 WHERE id = $1', [levelId, name]);
  return {
    result: await loadDimension(tx, dimensionId),
    changes: [
      {
        entity: 'dimension_level',
        entityId: levelId,
        action: 'update',
        summary: { changes: { name: { from: level.name, to: name } } },
      },
    ],
  };
}

/** A level can be deleted while it holds no members and no measure restricts editing to it. */
export async function deleteLevel(
  tx: Tx,
  dimensionId: string,
  levelId: string,
): Promise<MutationOutcome<Dimension>> {
  const dimension = await loadStandardDimension(tx, dimensionId);
  const level = await loadLevel(tx, dimensionId, levelId);
  const blocking: BlockingData[] = [];
  const members = await tx.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM member WHERE level_id = $1',
    [levelId],
  );
  const memberCount = members.rows[0]?.n ?? 0;
  if (memberCount > 0) {
    blocking.push({
      kind: 'members',
      id: levelId,
      code: level.name,
      count: memberCount,
      description: `level ${level.name} has ${memberCount} members`,
    });
  }
  const measures = await tx.query<{ id: string; code: string }>(
    `SELECT id::text, code FROM measure
      WHERE editable_levels -> $1 @> to_jsonb($2::text) ORDER BY id`,
    [dimensionId, levelId],
  );
  for (const measure of measures.rows) {
    blocking.push({
      kind: 'measure',
      id: measure.id,
      code: measure.code,
      count: 1,
      description: `measure ${measure.code} can be edited at this level`,
    });
  }
  if (blocking.length > 0) {
    throw new ModelConstraintError(`Level ${level.name} is still in use`, blocking);
  }
  if (dimension.levels.length === 1) {
    throw new ModelValidationError('A dimension needs at least one level');
  }
  await tx.query('DELETE FROM dimension_level WHERE id = $1', [levelId]);
  // Close the gap, shallowest first.
  for (const other of dimension.levels) {
    if (other.depth > level.depth) {
      await tx.query('UPDATE dimension_level SET depth = depth - 1 WHERE id = $1', [other.id]);
    }
  }
  return {
    result: await loadDimension(tx, dimensionId),
    changes: [
      {
        entity: 'dimension_level',
        entityId: levelId,
        action: 'delete',
        summary: { dimensionId, name: level.name, depth: level.depth },
      },
    ],
  };
}

/**
 * Puts the levels in a new top-to-leaf order. A member's depth is its level's depth, so a level
 * whose depth changes must have no members (D16): the blocking data lists those levels. Levels
 * that keep their depth may hold members. The body must name every level of the dimension.
 */
export async function reorderLevels(
  tx: Tx,
  dimensionId: string,
  input: ReorderLevels,
): Promise<MutationOutcome<Dimension>> {
  const dimension = await loadStandardDimension(tx, dimensionId);
  const known = new Set(dimension.levels.map((level) => level.id));
  const sameLevels =
    input.levelIds.length === known.size && input.levelIds.every((levelId) => known.has(levelId));
  if (!sameLevels) {
    throw new ModelValidationError('levelIds must list every level of the dimension exactly once');
  }
  const before = new Map(dimension.levels.map((level) => [level.id, level]));
  const moved = input.levelIds
    .map((levelId, depth) => ({ level: before.get(levelId) as LevelRow, depth }))
    .filter(({ level, depth }) => level.depth !== depth);
  if (moved.length === 0) {
    return { result: dimension, changes: [] };
  }
  const blocking: BlockingData[] = [];
  for (const { level } of moved) {
    const members = await tx.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM member WHERE level_id = $1',
      [level.id],
    );
    const count = members.rows[0]?.n ?? 0;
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
  // The depths are permuted, so two rows briefly share one: check uniqueness at commit.
  await tx.query('SET CONSTRAINTS dimension_level_depth_key DEFERRED');
  for (const { level, depth } of moved) {
    await tx.query('UPDATE dimension_level SET depth = $2 WHERE id = $1', [level.id, depth]);
  }
  return {
    result: await loadDimension(tx, dimensionId),
    changes: moved.map(({ level, depth }) => ({
      entity: 'dimension_level',
      entityId: level.id,
      action: 'update' as const,
      summary: {
        dimensionId,
        name: level.name,
        changes: { depth: { from: level.depth, to: depth } },
      },
    })),
  };
}
