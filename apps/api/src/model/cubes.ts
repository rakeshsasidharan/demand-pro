import {
  MAX_GENERATED_INTERSECTIONS,
  type BlockingData,
  type Cube,
  type CreateCube,
  type GenerateIntersections,
  type UpdateCube,
} from '@demandpro/domain';
import { ModelConstraintError, ModelValidationError, NotFoundError } from './errors';
import { measuresBrokenByDimensions } from './measures';
import { diffFields, type MutationOutcome, type Tx } from './transaction';

export interface CubeView extends Cube {
  code: string;
}

export async function loadCube(tx: Tx, id: string): Promise<CubeView> {
  const cube = await tx.query<{ id: string; code: string; name: string }>(
    'SELECT id::text, code, name FROM cube WHERE id = $1',
    [id],
  );
  const row = cube.rows[0];
  if (row === undefined) {
    throw new NotFoundError('Cube', id);
  }
  const dimensions = await tx.query<{ dimension_id: string }>(
    'SELECT dimension_id::text FROM cube_dimension WHERE cube_id = $1 ORDER BY position',
    [id],
  );
  return { ...row, dimensionIds: dimensions.rows.map((d) => d.dimension_id) };
}

async function requireStandardDimensions(tx: Tx, dimensionIds: readonly string[]): Promise<void> {
  const found = await tx.query<{ id: string; kind: string }>(
    'SELECT id::text, kind FROM dimension WHERE id = ANY ($1::bigint[])',
    [dimensionIds],
  );
  const byId = new Map(found.rows.map((row) => [row.id, row.kind]));
  dimensionIds.forEach((id, index) => {
    const kind = byId.get(id);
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

async function insertCubeDimensions(
  tx: Tx,
  cubeId: string,
  dimensionIds: readonly string[],
): Promise<void> {
  for (const [position, dimensionId] of dimensionIds.entries()) {
    await tx.query(
      'INSERT INTO cube_dimension (cube_id, dimension_id, position) VALUES ($1, $2, $3)',
      [cubeId, dimensionId, position],
    );
  }
}

export async function createCube(tx: Tx, input: CreateCube): Promise<MutationOutcome<CubeView>> {
  await requireStandardDimensions(tx, input.dimensionIds);
  const inserted = await tx.query<{ id: string }>(
    'INSERT INTO cube (code, name) VALUES ($1, $2) RETURNING id::text',
    [input.code, input.name],
  );
  const id = inserted.rows[0]?.id ?? '';
  await insertCubeDimensions(tx, id, input.dimensionIds);
  return {
    result: await loadCube(tx, id),
    changes: [
      {
        entity: 'cube',
        entityId: id,
        action: 'create',
        summary: { code: input.code, name: input.name, dimensionIds: input.dimensionIds },
      },
    ],
  };
}

async function intersectionBlockers(tx: Tx, cube: CubeView): Promise<BlockingData[]> {
  const blocking: BlockingData[] = [];
  const count = await tx.query<{ n: string }>(
    'SELECT count(*)::text AS n FROM intersection WHERE cube_id = $1',
    [cube.id],
  );
  const intersections = Number(count.rows[0]?.n ?? '0');
  if (intersections > 0) {
    blocking.push({
      kind: 'intersections',
      id: cube.id,
      code: cube.code,
      count: intersections,
      description: `cube ${cube.code} has ${intersections.toLocaleString('en-US')} intersections`,
    });
  }
  const values = await tx.query<{ id: string; code: string; n: string }>(
    `SELECT m.id::text, m.code, count(*)::text AS n
       FROM planning_value pv JOIN measure m ON m.id = pv.measure_id
      WHERE m.cube_id = $1 GROUP BY m.id, m.code ORDER BY m.id`,
    [cube.id],
  );
  for (const row of values.rows) {
    blocking.push({
      kind: 'measure_values',
      id: row.id,
      code: row.code,
      count: Number(row.n),
      description: `measure ${row.code} has ${Number(row.n).toLocaleString('en-US')} values`,
    });
  }
  return blocking;
}

/**
 * Renames a cube, or changes its dimension set. Intersections store one member per dimension
 * in cube order, so the dimension set is fixed once a cube has intersections (D16).
 */
export async function updateCube(
  tx: Tx,
  id: string,
  input: UpdateCube,
): Promise<MutationOutcome<CubeView>> {
  const before = await loadCube(tx, id);
  const dimensionIds = input.dimensionIds ?? before.dimensionIds;
  const dimensionsChanged = JSON.stringify(dimensionIds) !== JSON.stringify(before.dimensionIds);
  if (dimensionsChanged) {
    const blocking = await intersectionBlockers(tx, before);
    if (blocking.length > 0) {
      const removed = before.dimensionIds.filter(
        (dimensionId) => !dimensionIds.includes(dimensionId),
      );
      throw new ModelConstraintError(
        removed.length > 0
          ? `A dimension cannot be removed from cube ${before.code} while it has data`
          : `The dimensions of cube ${before.code} cannot change while it has data`,
        blocking,
      );
    }
    await requireStandardDimensions(tx, dimensionIds);
    const broken = await measuresBrokenByDimensions(tx, id, dimensionIds);
    if (broken.length > 0) {
      throw new ModelConstraintError(
        `Measures of cube ${before.code} depend on its current dimensions`,
        broken,
      );
    }
  }
  const next = { code: input.code ?? before.code, name: input.name ?? before.name, dimensionIds };
  const changes = diffFields(
    { code: before.code, name: before.name, dimensionIds: before.dimensionIds },
    next,
  );
  if (Object.keys(changes).length === 0) {
    return { result: before, changes: [] };
  }
  await tx.query('UPDATE cube SET code = $2, name = $3 WHERE id = $1', [id, next.code, next.name]);
  if (dimensionsChanged) {
    await tx.query('DELETE FROM cube_dimension WHERE cube_id = $1', [id]);
    await insertCubeDimensions(tx, id, dimensionIds);
  }
  return {
    result: await loadCube(tx, id),
    changes: [{ entity: 'cube', entityId: id, action: 'update', summary: { changes } }],
  };
}

/** A cube can be deleted while it has no measures; its (value-less) intersections go with it. */
export async function deleteCube(tx: Tx, id: string): Promise<MutationOutcome<null>> {
  const cube = await loadCube(tx, id);
  const measures = await tx.query<{ id: string; code: string }>(
    'SELECT id::text, code FROM measure WHERE cube_id = $1 ORDER BY id',
    [id],
  );
  if (measures.rows.length > 0) {
    throw new ModelConstraintError(
      `Cube ${cube.code} still has measures`,
      measures.rows.map((measure) => ({
        kind: 'measure',
        id: measure.id,
        code: measure.code,
        count: 1,
        description: `measure ${measure.code} belongs to this cube`,
      })),
    );
  }
  await tx.query('DELETE FROM intersection WHERE cube_id = $1', [id]);
  await tx.query('DELETE FROM cube_dimension WHERE cube_id = $1', [id]);
  await tx.query('DELETE FROM cube WHERE id = $1', [id]);
  return {
    result: null,
    changes: [
      {
        entity: 'cube',
        entityId: id,
        action: 'delete',
        summary: { code: cube.code, name: cube.name },
      },
    ],
  };
}

/** SQL for the leaf members under a selection of one dimension: `$n` is the selected ids. */
function leavesSql(parameter: number): string {
  return `(WITH RECURSIVE selected AS (
              SELECT id FROM member WHERE id = ANY ($${parameter}::bigint[])
              UNION
              SELECT c.id FROM member c JOIN selected s ON c.parent_id = s.id
            )
            SELECT m.id FROM member m JOIN selected s ON s.id = m.id
             WHERE m.is_leaf AND m.parent_id IS NOT NULL)`;
}

export interface GenerateIntersectionsResult {
  /** Combinations the selection describes. */
  combinations: number;
  created: number;
  alreadyExisting: number;
}

/** Creates every combination of the selected members' leaves (D17); existing ones are kept. */
export async function generateIntersections(
  tx: Tx,
  cubeId: string,
  input: GenerateIntersections,
): Promise<MutationOutcome<GenerateIntersectionsResult>> {
  const cube = await loadCube(tx, cubeId);
  if (input.selections.length !== cube.dimensionIds.length) {
    throw new ModelValidationError(
      `selections needs one list per cube dimension (${cube.dimensionIds.length}), got ${input.selections.length}`,
    );
  }

  let combinations = 1;
  for (const [index, dimensionId] of cube.dimensionIds.entries()) {
    const selected = [...new Set(input.selections[index] ?? [])];
    const valid = await tx.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM member WHERE dimension_id = $1 AND id = ANY ($2::bigint[])',
      [dimensionId, selected],
    );
    if ((valid.rows[0]?.n ?? 0) !== selected.length) {
      throw new ModelValidationError(
        `selections[${index}]: every member must belong to dimension "${dimensionId}"`,
      );
    }
    const leaves = await tx.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ${leavesSql(1)} AS leaves`,
      [selected],
    );
    combinations *= Number(leaves.rows[0]?.n ?? '0');
    if (combinations > MAX_GENERATED_INTERSECTIONS) {
      throw new ModelValidationError(
        `The selection describes more than ${MAX_GENERATED_INTERSECTIONS.toLocaleString('en-US')} combinations: select fewer members`,
      );
    }
  }

  let created = 0;
  if (combinations > 0) {
    const sources = cube.dimensionIds
      .map((_, index) => `${leavesSql(index + 2)} AS d${index}`)
      .join(' CROSS JOIN ');
    const tuple = cube.dimensionIds.map((_, index) => `d${index}.id`).join(', ');
    const order = cube.dimensionIds.map((_, index) => `d${index}.id`).join(', ');
    const inserted = await tx.query(
      `INSERT INTO intersection (cube_id, member_ids)
       SELECT $1::bigint, ARRAY[${tuple}]::bigint[] FROM ${sources} ORDER BY ${order}
       ON CONFLICT (cube_id, member_ids) DO NOTHING`,
      [cubeId, ...input.selections.map((selection) => [...new Set(selection)])],
    );
    created = inserted.rowCount ?? 0;
  }
  const alreadyExisting = combinations - created;
  return {
    result: { combinations, created, alreadyExisting },
    changes:
      created === 0
        ? []
        : [
            {
              entity: 'intersection',
              entityId: cubeId,
              action: 'generate',
              summary: { cubeId, combinations, created, alreadyExisting },
            },
          ],
  };
}
