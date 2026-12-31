import {
  createMeasureDefinitionSchema,
  MeasureDefinitionSchema,
  validateMeasureAgainstCube,
  validationIssues,
  type Aggregation,
  type BlockingData,
  type CreateMeasure,
  type MeasureDefinition,
  type UpdateMeasure,
} from '@demandpro/domain';
import type { ValueCounts } from '../event_log/value_counts';
import { ModelConstraintError, ModelValidationError, NotFoundError } from '../model/errors';
import { allocateIds, type DocumentCube, type ModelDocument } from './document';
import { diffFields, unchanged, type DocumentChange } from './document_change';
import type { LoadedModel } from './loaded_model';

/**
 * The admin changes to measures over the model document, with the checks of `checkMeasure`
 * reading the document instead of the database. A delete or a move to another cube is guarded
 * by the measure's values in the frozen scenarios (design §14.3). Edit history no longer blocks
 * a delete (§14.5, accepted 2026-12-20): the audit trail keeps the measure's id and code.
 */

/** Whether a custom aggregator name is registered on the server. */
export type AggregatorRegistry = (name: string) => boolean;

/**
 * What the measure checks read of a model document, in either format: its cubes, its dimensions
 * (levels only in the tree format), and its measures.
 */
export interface MeasureDocument {
  readonly cubes: readonly DocumentCube[];
  readonly dimensions: readonly {
    readonly id: string;
    readonly kind: string;
    readonly levels?: readonly { readonly id: string }[];
  }[];
  readonly measures: readonly MeasureDefinition[];
}

interface CubeContext {
  readonly dimensionIds: readonly string[];
  readonly timeDimensionId: string;
  readonly measures: readonly MeasureDefinition[];
}

function measureIndex(model: LoadedModel, id: string): number {
  const index = model.measureById.get(id);
  if (index === undefined) {
    throw new NotFoundError('Measure', id);
  }
  return index;
}

/** The cube, its dimensions and measures, as `checkMeasure` needs them. */
export function cubeContext(
  document: MeasureDocument,
  cubeId: string,
  dimensionIds?: readonly string[],
): CubeContext {
  const cube = document.cubes.find((candidate) => candidate.id === cubeId);
  if (cube === undefined) {
    throw new NotFoundError('Cube', cubeId);
  }
  const time = document.dimensions.find((dimension) => dimension.kind === 'time');
  if (time === undefined) {
    throw new ModelValidationError(
      'Configure the time dimension first: every measure includes time (D14)',
    );
  }
  return {
    dimensionIds: dimensionIds ?? cube.dimensionIds,
    timeDimensionId: time.id,
    measures: document.measures
      .filter((measure) => measure.cubeId === cubeId)
      .sort((a, b) => Number(a.id) - Number(b.id)),
  };
}

function hasCustomRule(aggregation: Aggregation): boolean {
  return (
    aggregation.default === 'custom' ||
    (aggregation.overrides ?? []).some((override) => override.rule === 'custom')
  );
}

/** Everything about a measure that needs more than its own fields: cube, weight, registry, levels. */
export function checkMeasure(
  document: MeasureDocument,
  measure: MeasureDefinition,
  context: CubeContext,
  isRegistered: AggregatorRegistry,
): void {
  const issues: { path: string; message: string }[] = [];
  const schema = createMeasureDefinitionSchema({
    cube: { id: measure.cubeId, dimensionIds: [...context.dimensionIds] },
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
    const dimension = document.dimensions.find((candidate) => candidate.id === dimensionId);
    const found = new Set(dimension?.levels?.map((level) => level.id) ?? []);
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
      cube: { id: measure.cubeId, dimensionIds: [...context.dimensionIds] },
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

/** The values of one measure, as today's blocking entry, or nothing when it holds none. */
export function valueBlocking(counts: ValueCounts, measure: MeasureDefinition): BlockingData[] {
  const values = counts.totals().get(measure.id) ?? 0;
  return values > 0
    ? [
        {
          kind: 'measure_values',
          id: measure.id,
          code: measure.code,
          count: values,
          description: `measure ${measure.code} has ${values.toLocaleString('en-US')} values`,
        },
      ]
    : [];
}

/** Measures of the same cube that use `id` as their weight or their override baseline. */
export function referenceBlocking(
  document: MeasureDocument,
  measure: MeasureDefinition,
): BlockingData[] {
  const blocking: BlockingData[] = [];
  for (const other of cubeContext(document, measure.cubeId).measures) {
    if (other.aggregation.weightMeasureId === measure.id) {
      blocking.push({
        kind: 'weight_measure',
        id: other.id,
        code: other.code,
        count: 1,
        description: `measure ${other.code} uses this measure as its weight`,
      });
    }
    if (other.override?.baselineMeasureId === measure.id) {
      blocking.push({
        kind: 'override_measure',
        id: other.id,
        code: other.code,
        count: 1,
        description: `measure ${other.code} overrides this measure`,
      });
    }
  }
  return blocking;
}

function withMeasures(document: ModelDocument, measures: MeasureDefinition[]): ModelDocument {
  return { ...document, measures };
}

export function createMeasure(
  model: LoadedModel,
  input: CreateMeasure,
  isRegistered: AggregatorRegistry,
): DocumentChange<MeasureDefinition> {
  const context = cubeContext(model.document, input.cubeId);
  const allocated = allocateIds(model.document, 'measure', 1);
  const id = allocated.ids[0] as string;
  const displayOrder =
    input.displayOrder ?? Math.max(0, ...context.measures.map((m) => m.displayOrder)) + 1;
  const measure: MeasureDefinition = {
    id,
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
  checkMeasure(model.document, { ...measure, id: '0' }, context, isRegistered);
  return {
    result: measure,
    document: withMeasures(allocated.document, [...model.document.measures, measure]),
    change: {
      entity: 'measure',
      entityId: id,
      action: 'create',
      summary: {
        code: measure.code,
        name: measure.name,
        cubeId: measure.cubeId,
        aggregation: measure.aggregation,
      },
    },
  };
}

export function updateMeasure(
  model: LoadedModel,
  id: string,
  input: UpdateMeasure,
  isRegistered: AggregatorRegistry,
): DocumentChange<MeasureDefinition> {
  const index = measureIndex(model, id);
  const before = model.document.measures[index] as MeasureDefinition;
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

  const moved = merged.cubeId !== before.cubeId;
  const references = moved ? referenceBlocking(model.document, before) : [];
  const moveMessage = `Measure ${before.code} cannot move to another cube (its dimensions would change)`;

  const check = (): void => {
    checkMeasure(model.document, merged, cubeContext(model.document, merged.cubeId), isRegistered);
  };
  if (!moved) {
    check();
  }
  const changes = diffFields(
    before as unknown as Record<string, unknown>,
    merged as unknown as Record<string, unknown>,
  );
  if (Object.keys(changes).length === 0) {
    return unchanged(model, before);
  }
  return {
    result: merged,
    document: withMeasures(
      model.document,
      model.document.measures.map((measure, at) => (at === index ? merged : measure)),
    ),
    change: { entity: 'measure', entityId: id, action: 'update', summary: { changes } },
    ...(moved
      ? {
          guard: (counts: ValueCounts) => {
            const blocking = [...valueBlocking(counts, before), ...references];
            if (blocking.length > 0) {
              throw new ModelConstraintError(moveMessage, blocking);
            }
            check();
          },
        }
      : {}),
  };
}

/**
 * A measure can be deleted once it holds no values and nothing refers to it. A measure whose
 * cells were all cleared holds no values (§14.5, accepted 2026-12-20).
 */
export function deleteMeasure(model: LoadedModel, id: string): DocumentChange<null> {
  const index = measureIndex(model, id);
  const measure = model.document.measures[index] as MeasureDefinition;
  const references = referenceBlocking(model.document, measure);
  const worksheets: BlockingData[] = model.document.worksheets
    .filter((worksheet) => worksheet.measureIds.includes(id))
    .sort((a, b) => Number(a.id) - Number(b.id))
    .map((worksheet) => ({
      kind: 'worksheet',
      id: worksheet.id,
      count: 1,
      description: `worksheet "${worksheet.name}" shows this measure`,
    }));
  return {
    result: null,
    document: withMeasures(
      model.document,
      model.document.measures.filter((_, at) => at !== index),
    ),
    change: {
      entity: 'measure',
      entityId: id,
      action: 'delete',
      summary: { code: measure.code, name: measure.name, cubeId: measure.cubeId },
    },
    guard: (counts) => {
      const blocking = [...valueBlocking(counts, measure), ...references, ...worksheets];
      if (blocking.length > 0) {
        throw new ModelConstraintError(`Measure ${measure.code} is still in use`, blocking);
      }
    },
  };
}

/**
 * Checks the measures of a cube against a new dimension set. Returns the issues per measure, so
 * a cube change can name the measures it would break.
 */
export function measuresBrokenByDimensions(
  document: MeasureDocument,
  cubeId: string,
  dimensionIds: readonly string[],
): BlockingData[] {
  const context = cubeContext(document, cubeId, dimensionIds);
  const broken: BlockingData[] = [];
  for (const measure of context.measures) {
    const parsed = MeasureDefinitionSchema.safeParse(measure);
    const issues = validateMeasureAgainstCube(measure, {
      cube: { id: cubeId, dimensionIds: [...context.dimensionIds] },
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
