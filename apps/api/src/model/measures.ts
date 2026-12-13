import {
  createMeasureDefinitionSchema,
  validationIssues,
  validateMeasureAgainstCube,
  MeasureDefinitionSchema,
  type Aggregation,
  type BlockingData,
  type CreateMeasure,
  type MeasureDefinition,
  type UpdateMeasure,
} from '@demandpro/domain';
import { ModelConstraintError, ModelValidationError, NotFoundError } from './errors';
import { diffFields, type MutationOutcome, type Tx } from './transaction';

interface MeasureRow {
  id: string;
  code: string;
  name: string;
  cube_id: string;
  display_order: number;
  aggregation: Aggregation;
  editable: boolean;
  editable_levels: Record<string, string[]> | null;
  spread_fallback: 'equal' | 'reject';
  validation: MeasureDefinition['validation'] | null;
  override: MeasureDefinition['override'] | null;
  number_format: MeasureDefinition['numberFormat'];
}

const MEASURE_SELECT = `
  SELECT id::text, code, name, cube_id::text, display_order, aggregation, editable,
         editable_levels, spread_fallback, validation, override, number_format
    FROM measure`;

function toMeasure(row: MeasureRow): MeasureDefinition {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    cubeId: row.cube_id,
    displayOrder: row.display_order,
    aggregation: row.aggregation,
    editable: row.editable,
    ...(row.editable_levels === null ? {} : { editableLevels: row.editable_levels }),
    spreadFallback: row.spread_fallback,
    ...(row.validation === null ? {} : { validation: row.validation }),
    ...(row.override === null ? {} : { override: row.override }),
    numberFormat: row.number_format,
  };
}

export async function loadMeasure(tx: Tx, id: string): Promise<MeasureDefinition> {
  const result = await tx.query<MeasureRow>(`${MEASURE_SELECT} WHERE id = $1`, [id]);
  const row = result.rows[0];
  if (row === undefined) {
    throw new NotFoundError('Measure', id);
  }
  return toMeasure(row);
}

export async function loadCubeMeasures(tx: Tx, cubeId: string): Promise<MeasureDefinition[]> {
  const result = await tx.query<MeasureRow>(`${MEASURE_SELECT} WHERE cube_id = $1 ORDER BY id`, [
    cubeId,
  ]);
  return result.rows.map(toMeasure);
}

interface CubeContext {
  dimensionIds: string[];
  timeDimensionId: string;
  measures: MeasureDefinition[];
}

async function loadCubeContext(
  tx: Tx,
  cubeId: string,
  dimensionIds?: readonly string[],
): Promise<CubeContext> {
  const cube = await tx.query<{ id: string }>('SELECT id::text FROM cube WHERE id = $1', [cubeId]);
  if (cube.rows[0] === undefined) {
    throw new NotFoundError('Cube', cubeId);
  }
  const dims =
    dimensionIds ??
    (
      await tx.query<{ dimension_id: string }>(
        'SELECT dimension_id::text FROM cube_dimension WHERE cube_id = $1 ORDER BY position',
        [cubeId],
      )
    ).rows.map((row) => row.dimension_id);
  const time = await tx.query<{ id: string }>(`SELECT id::text FROM dimension WHERE kind = 'time'`);
  const timeDimensionId = time.rows[0]?.id;
  if (timeDimensionId === undefined) {
    throw new ModelValidationError(
      'Configure the time dimension first: every measure includes time (D14)',
    );
  }
  return { dimensionIds: [...dims], timeDimensionId, measures: await loadCubeMeasures(tx, cubeId) };
}

function hasCustomRule(aggregation: Aggregation): boolean {
  return (
    aggregation.default === 'custom' ||
    (aggregation.overrides ?? []).some((override) => override.rule === 'custom')
  );
}

/** Everything about a measure that needs more than its own fields: cube, weight, registry, levels. */
async function checkMeasure(
  tx: Tx,
  measure: MeasureDefinition,
  context: CubeContext,
  isRegistered: (name: string) => boolean,
): Promise<void> {
  const issues: Array<{ path: string; message: string }> = [];
  const schema = createMeasureDefinitionSchema({
    cube: { id: measure.cubeId, dimensionIds: context.dimensionIds },
    timeDimensionId: context.timeDimensionId,
    cubeMeasureIds: context.measures.map((other) => other.id),
    cubeMeasures: context.measures.filter((other) => other.id !== measure.id),
  });
  const parsed = schema.safeParse(measure);
  if (!parsed.success) {
    issues.push(...validationIssues(parsed.error));
  }

  const { aggregation } = measure;
  if (
    hasCustomRule(aggregation) &&
    aggregation.customAggregator !== undefined &&
    !isRegistered(aggregation.customAggregator)
  ) {
    issues.push({
      path: 'aggregation.customAggregator',
      message: `custom aggregator "${aggregation.customAggregator}" is not registered`,
    });
  }

  for (const [dimensionId, levelIds] of Object.entries(measure.editableLevels ?? {})) {
    const known = await tx.query<{ id: string }>(
      'SELECT id::text FROM dimension_level WHERE dimension_id = $1 AND id = ANY ($2::bigint[])',
      [dimensionId, levelIds],
    );
    const found = new Set(known.rows.map((row) => row.id));
    for (const levelId of levelIds) {
      if (!found.has(levelId)) {
        issues.push({
          path: `editableLevels.${dimensionId}`,
          message: `level "${levelId}" does not belong to dimension "${dimensionId}"`,
        });
      }
    }
  }

  // Measures that override this one must still be valid against its new definition (D21).
  for (const dependent of context.measures) {
    if (dependent.override?.baselineMeasureId !== measure.id || dependent.id === measure.id) {
      continue;
    }
    const others = context.measures.map((other) => (other.id === measure.id ? measure : other));
    for (const issue of validateMeasureAgainstCube(dependent, {
      cube: { id: measure.cubeId, dimensionIds: context.dimensionIds },
      timeDimensionId: context.timeDimensionId,
      cubeMeasureIds: others.map((other) => other.id),
      cubeMeasures: others.filter((other) => other.id !== dependent.id),
    })) {
      issues.push({
        path: issue.path.join('.'),
        message: `measure ${dependent.code} overrides this measure: ${issue.message}`,
      });
    }
  }

  // A weight chain that loops back to this measure could never be evaluated.
  const byId = new Map(context.measures.map((other) => [other.id, other]));
  const seen = new Set<string>([measure.id]);
  let next = aggregation.weightMeasureId;
  while (next !== undefined && next !== measure.id && !seen.has(next)) {
    seen.add(next);
    next = byId.get(next)?.aggregation.weightMeasureId;
  }
  if (next !== undefined && next === measure.id && aggregation.weightMeasureId !== measure.id) {
    issues.push({
      path: 'aggregation.weightMeasureId',
      message: 'the weight measures form a cycle',
    });
  }

  if (issues.length > 0) {
    throw new ModelValidationError(
      `Invalid measure: ${issues[0]?.path === '' ? '' : `${issues[0]?.path}: `}${issues[0]?.message}`,
      issues,
    );
  }
}

async function valueCount(tx: Tx, measureId: string): Promise<number> {
  const result = await tx.query<{ n: string }>(
    'SELECT count(*)::text AS n FROM planning_value WHERE measure_id = $1',
    [measureId],
  );
  return Number(result.rows[0]?.n ?? '0');
}

export async function createMeasure(
  tx: Tx,
  input: CreateMeasure,
  isRegistered: (name: string) => boolean,
): Promise<MutationOutcome<MeasureDefinition>> {
  const context = await loadCubeContext(tx, input.cubeId);
  const displayOrder =
    input.displayOrder ?? Math.max(0, ...context.measures.map((m) => m.displayOrder)) + 1;
  const candidate: MeasureDefinition = {
    id: '0',
    code: input.code,
    name: input.name,
    cubeId: input.cubeId,
    displayOrder,
    aggregation: input.aggregation,
    editable: input.editable ?? false,
    ...(input.editableLevels === undefined ? {} : { editableLevels: input.editableLevels }),
    spreadFallback: input.spreadFallback ?? 'equal',
    ...(input.validation === undefined ? {} : { validation: input.validation }),
    ...(input.override === undefined ? {} : { override: input.override }),
    numberFormat: input.numberFormat,
  };
  await checkMeasure(tx, candidate, context, isRegistered);
  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO measure (code, name, cube_id, display_order, aggregation, editable, editable_levels,
                          spread_fallback, validation, override, number_format)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8, $9::jsonb, $10::jsonb, $11::jsonb)
     RETURNING id::text`,
    [
      candidate.code,
      candidate.name,
      candidate.cubeId,
      candidate.displayOrder,
      JSON.stringify(candidate.aggregation),
      candidate.editable,
      candidate.editableLevels === undefined ? null : JSON.stringify(candidate.editableLevels),
      candidate.spreadFallback,
      candidate.validation === undefined ? null : JSON.stringify(candidate.validation),
      candidate.override === undefined ? null : JSON.stringify(candidate.override),
      JSON.stringify(candidate.numberFormat),
    ],
  );
  const id = inserted.rows[0]?.id ?? '';
  return {
    result: await loadMeasure(tx, id),
    changes: [
      {
        entity: 'measure',
        entityId: id,
        action: 'create',
        summary: {
          code: candidate.code,
          name: candidate.name,
          cubeId: candidate.cubeId,
          aggregation: candidate.aggregation,
        },
      },
    ],
  };
}

export async function updateMeasure(
  tx: Tx,
  id: string,
  input: UpdateMeasure,
  isRegistered: (name: string) => boolean,
): Promise<MutationOutcome<MeasureDefinition>> {
  const before = await loadMeasure(tx, id);
  const merged: MeasureDefinition = {
    id,
    code: input.code ?? before.code,
    name: input.name ?? before.name,
    cubeId: input.cubeId ?? before.cubeId,
    displayOrder: input.displayOrder ?? before.displayOrder,
    aggregation: input.aggregation ?? before.aggregation,
    editable: input.editable ?? before.editable,
    spreadFallback: input.spreadFallback ?? before.spreadFallback,
    numberFormat: input.numberFormat ?? before.numberFormat,
  };
  const editableLevels =
    input.editableLevels === undefined
      ? before.editableLevels
      : (input.editableLevels ?? undefined);
  if (editableLevels !== undefined) {
    merged.editableLevels = editableLevels;
  }
  const validation =
    input.validation === undefined ? before.validation : (input.validation ?? undefined);
  if (validation !== undefined) {
    merged.validation = validation;
  }
  const override = input.override === undefined ? before.override : (input.override ?? undefined);
  if (override !== undefined) {
    merged.override = override;
  }

  if (merged.cubeId !== before.cubeId) {
    const blocking: BlockingData[] = [];
    const values = await valueCount(tx, id);
    if (values > 0) {
      blocking.push({
        kind: 'measure_values',
        id,
        code: before.code,
        count: values,
        description: `measure ${before.code} has ${values.toLocaleString('en-US')} values`,
      });
    }
    for (const other of await loadCubeMeasures(tx, before.cubeId)) {
      if (other.aggregation.weightMeasureId === id) {
        blocking.push({
          kind: 'weight_measure',
          id: other.id,
          code: other.code,
          count: 1,
          description: `measure ${other.code} uses this measure as its weight`,
        });
      }
      if (other.override?.baselineMeasureId === id) {
        blocking.push({
          kind: 'override_measure',
          id: other.id,
          code: other.code,
          count: 1,
          description: `measure ${other.code} overrides this measure`,
        });
      }
    }
    if (blocking.length > 0) {
      throw new ModelConstraintError(
        `Measure ${before.code} cannot move to another cube (its dimensions would change)`,
        blocking,
      );
    }
  }

  const context = await loadCubeContext(tx, merged.cubeId);
  await checkMeasure(tx, merged, context, isRegistered);
  const changes = diffFields(
    before as unknown as Record<string, unknown>,
    merged as unknown as Record<string, unknown>,
  );
  if (Object.keys(changes).length === 0) {
    return { result: before, changes: [] };
  }
  await tx.query(
    `UPDATE measure SET code = $2, name = $3, cube_id = $4, display_order = $5, aggregation = $6::jsonb,
            editable = $7, editable_levels = $8::jsonb, spread_fallback = $9, validation = $10::jsonb,
            number_format = $11::jsonb, override = $12::jsonb
      WHERE id = $1`,
    [
      id,
      merged.code,
      merged.name,
      merged.cubeId,
      merged.displayOrder,
      JSON.stringify(merged.aggregation),
      merged.editable,
      merged.editableLevels === undefined ? null : JSON.stringify(merged.editableLevels),
      merged.spreadFallback,
      merged.validation === undefined ? null : JSON.stringify(merged.validation),
      JSON.stringify(merged.numberFormat),
      merged.override === undefined ? null : JSON.stringify(merged.override),
    ],
  );
  return {
    result: await loadMeasure(tx, id),
    changes: [{ entity: 'measure', entityId: id, action: 'update', summary: { changes } }],
  };
}

/** A measure can be deleted once it holds no values and nothing refers to it. */
export async function deleteMeasure(tx: Tx, id: string): Promise<MutationOutcome<null>> {
  const measure = await loadMeasure(tx, id);
  const blocking: BlockingData[] = [];
  const values = await valueCount(tx, id);
  if (values > 0) {
    blocking.push({
      kind: 'measure_values',
      id,
      code: measure.code,
      count: values,
      description: `measure ${measure.code} has ${values.toLocaleString('en-US')} values`,
    });
  }
  for (const other of await loadCubeMeasures(tx, measure.cubeId)) {
    if (other.aggregation.weightMeasureId === id) {
      blocking.push({
        kind: 'weight_measure',
        id: other.id,
        code: other.code,
        count: 1,
        description: `measure ${other.code} uses this measure as its weight`,
      });
    }
    if (other.override?.baselineMeasureId === id) {
      blocking.push({
        kind: 'override_measure',
        id: other.id,
        code: other.code,
        count: 1,
        description: `measure ${other.code} overrides this measure`,
      });
    }
  }
  const worksheets = await tx.query<{ id: string; name: string }>(
    'SELECT id::text, name FROM worksheet WHERE $1::bigint = ANY (measure_ids) ORDER BY id',
    [id],
  );
  for (const worksheet of worksheets.rows) {
    blocking.push({
      kind: 'worksheet',
      id: worksheet.id,
      count: 1,
      description: `worksheet "${worksheet.name}" shows this measure`,
    });
  }
  if (blocking.length > 0) {
    throw new ModelConstraintError(`Measure ${measure.code} is still in use`, blocking);
  }
  await tx.query('DELETE FROM measure WHERE id = $1', [id]);
  return {
    result: null,
    changes: [
      {
        entity: 'measure',
        entityId: id,
        action: 'delete',
        summary: { code: measure.code, name: measure.name, cubeId: measure.cubeId },
      },
    ],
  };
}

/**
 * Checks the existing measures of a cube against a new dimension set. Returns the issues per
 * measure, so a cube change can name the measures it would break.
 */
export async function measuresBrokenByDimensions(
  tx: Tx,
  cubeId: string,
  dimensionIds: readonly string[],
): Promise<BlockingData[]> {
  const context = await loadCubeContext(tx, cubeId, dimensionIds);
  const broken: BlockingData[] = [];
  for (const measure of context.measures) {
    const parsed = MeasureDefinitionSchema.safeParse(measure);
    const issues = validateMeasureAgainstCube(measure, {
      cube: { id: cubeId, dimensionIds: context.dimensionIds },
      timeDimensionId: context.timeDimensionId,
      cubeMeasureIds: context.measures.map((other) => other.id),
      cubeMeasures: context.measures.filter((other) => other.id !== measure.id),
    });
    if (!parsed.success || issues.length > 0) {
      broken.push({
        kind: 'measure',
        id: measure.id,
        code: measure.code,
        count: 1,
        description: `measure ${measure.code} refers to a dimension that would leave the cube: ${issues[0]?.message ?? 'invalid definition'}`,
      });
    }
  }
  return broken;
}
