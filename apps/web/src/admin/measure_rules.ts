import {
  AggregationConfigError,
  createAggregatorRegistry,
  defineAggregator,
  effectiveRule,
  evaluationOrder,
  planEvaluation,
  validateAggregation,
  type AggregatorRegistry,
} from '@demandpro/aggregation';
import {
  CreateAttributeMeasureSchema,
  CreateMeasureSchema,
  createMeasureDefinitionSchema,
  type AggregationRule,
  type CreateMeasure,
  type MeasureDefinition,
  type NumberFormat,
  type RegisteredAggregator,
  type ReadCube,
  type SpreadFallback,
} from '@demandpro/domain';

export const RULES: ReadonlyArray<{ rule: AggregationRule; label: string; help: string }> = [
  { rule: 'sum', label: 'Sum', help: 'Adds the values. Edits are spread in proportion.' },
  { rule: 'average', label: 'Average', help: 'The mean of the values that are not empty.' },
  {
    rule: 'weightedAverage',
    label: 'Weighted average',
    help: 'The mean weighted by another measure of the same cube, which you choose below.',
  },
  { rule: 'min', label: 'Minimum', help: 'The smallest value.' },
  { rule: 'max', label: 'Maximum', help: 'The largest value.' },
  {
    rule: 'first',
    label: 'First',
    help: 'The first value in period order, for example opening stock.',
  },
  {
    rule: 'last',
    label: 'Last',
    help: 'The last value in period order, for example closing stock.',
  },
  { rule: 'custom', label: 'Custom', help: 'A registered custom aggregator, chosen below.' },
];

export interface MeasureDraft {
  code: string;
  name: string;
  cubeId: string;
  defaultRule: AggregationRule;
  overrides: Array<{ dimensionId: string; rule: AggregationRule }>;
  /** Dimension ids in evaluation order; `undefined` keeps the default (cube order, then time). */
  order: string[] | undefined;
  weightMeasureId: string;
  customAggregator: string;
  editable: boolean;
  /** Dimension id → level ids the measure may be edited at. Missing or empty means any level. */
  editableLevels: Record<string, string[]>;
  spreadFallback: SpreadFallback;
  min: string;
  max: string;
  integer: boolean;
  decimals: string;
  thousandsSeparator: boolean;
  prefix: string;
  suffix: string;
  negativeStyle: NumberFormat['negativeStyle'];
  nullDisplay: string;
}

/**
 * A dimension as the measure form needs it, in either model format: a tree dimension has levels
 * (which `editableLevels` may name); an attribute dimension has none (D28).
 */
export interface MeasureDimension {
  readonly id: string;
  readonly name: string;
  readonly kind: 'standard' | 'time';
  readonly levels?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

export interface MeasureContext {
  cubes: readonly ReadCube[];
  dimensions: readonly MeasureDimension[];
  /** Every measure in the model; the one being edited is `editingId`. */
  measures: readonly MeasureDefinition[];
  editingId?: string | undefined;
  registry?: AggregatorRegistry;
  /**
   * The model is in the attribute format (D27): a measure is editable at every grouping, so the
   * body has no `editableLevels` (D28).
   */
  attributeFormat?: boolean;
}

/**
 * A registry that knows the server's custom aggregators by key and flags, so the form can list
 * them and apply the homogeneity rule. The web app never evaluates them: the stand-ins refuse.
 */
export function registryFromServer(
  aggregators: readonly RegisteredAggregator[],
): AggregatorRegistry {
  const registry = createAggregatorRegistry();
  for (const { key, ordered, homogeneous } of aggregators) {
    const refuse = (): never => {
      throw new Error(`custom aggregator "${key}" runs on the server only`);
    };
    registry.register(
      key,
      defineAggregator({
        id: key,
        ordered,
        homogeneous,
        init: refuse,
        add: refuse,
        merge: refuse,
        finalize: refuse,
      }),
    );
  }
  return registry;
}

export function timeDimensionOf<D extends MeasureDimension>(
  dimensions: readonly D[],
): D | undefined {
  return dimensions.find((dimension) => dimension.kind === 'time');
}

export function emptyDraft(cubeId: string): MeasureDraft {
  return {
    code: '',
    name: '',
    cubeId,
    defaultRule: 'sum',
    overrides: [],
    order: undefined,
    weightMeasureId: '',
    customAggregator: '',
    editable: true,
    editableLevels: {},
    spreadFallback: 'equal',
    min: '',
    max: '',
    integer: false,
    decimals: '0',
    thousandsSeparator: true,
    prefix: '',
    suffix: '',
    negativeStyle: 'minus',
    nullDisplay: '—',
  };
}

export function draftFromMeasure(measure: MeasureDefinition): MeasureDraft {
  const { aggregation, validation, numberFormat } = measure;
  return {
    code: measure.code,
    name: measure.name,
    cubeId: measure.cubeId,
    defaultRule: aggregation.default,
    overrides: (aggregation.overrides ?? []).map((override) => ({ ...override })),
    order: aggregation.order === undefined ? undefined : [...aggregation.order],
    weightMeasureId: aggregation.weightMeasureId ?? '',
    customAggregator: aggregation.customAggregator ?? '',
    editable: measure.editable,
    editableLevels: Object.fromEntries(
      Object.entries(measure.editableLevels ?? {}).map(([id, levels]) => [id, [...levels]]),
    ),
    spreadFallback: measure.spreadFallback,
    min: validation?.min === undefined ? '' : String(validation.min),
    max: validation?.max === undefined ? '' : String(validation.max),
    integer: validation?.integer ?? false,
    decimals: String(numberFormat.decimals),
    thousandsSeparator: numberFormat.thousandsSeparator,
    prefix: numberFormat.prefix ?? '',
    suffix: numberFormat.suffix ?? '',
    negativeStyle: numberFormat.negativeStyle,
    nullDisplay: numberFormat.nullDisplay,
  };
}

/** The dimensions a cube's measure is aggregated over, in the default evaluation order. */
export function cubeDimensionIds(
  cube: ReadCube | undefined,
  dimensions: readonly MeasureDimension[],
): string[] {
  const time = timeDimensionOf(dimensions);
  return [...(cube?.dimensionIds ?? []), ...(time === undefined ? [] : [time.id])];
}

function toNumber(text: string): number | undefined {
  return text.trim() === '' ? undefined : Number(text);
}

/** The request body the draft describes; fields the form cannot express are left to validation. */
export function draftToPayload(draft: MeasureDraft, attributeFormat = false): unknown {
  const used = [draft.defaultRule, ...draft.overrides.map((override) => override.rule)];
  const min = toNumber(draft.min);
  const max = toNumber(draft.max);
  const validation = {
    ...(min === undefined ? {} : { min }),
    ...(max === undefined ? {} : { max }),
    ...(draft.integer ? { integer: true } : {}),
  };
  const editableLevels = Object.fromEntries(
    Object.entries(draft.editableLevels).filter(([, levels]) => levels.length > 0),
  );
  return {
    code: draft.code.trim(),
    name: draft.name.trim(),
    cubeId: draft.cubeId,
    aggregation: {
      default: draft.defaultRule,
      ...(draft.overrides.length > 0 ? { overrides: draft.overrides } : {}),
      ...(draft.order === undefined ? {} : { order: draft.order }),
      ...(used.includes('weightedAverage') && draft.weightMeasureId !== ''
        ? { weightMeasureId: draft.weightMeasureId }
        : {}),
      ...(used.includes('custom') && draft.customAggregator !== ''
        ? { customAggregator: draft.customAggregator }
        : {}),
    },
    editable: draft.editable,
    ...(attributeFormat ? {} : { editableLevels: draft.editable ? editableLevels : {} }),
    spreadFallback: draft.spreadFallback,
    validation,
    numberFormat: {
      decimals: draft.decimals.trim() === '' ? Number.NaN : Number(draft.decimals),
      thousandsSeparator: draft.thousandsSeparator,
      ...(draft.prefix === '' ? {} : { prefix: draft.prefix }),
      ...(draft.suffix === '' ? {} : { suffix: draft.suffix }),
      negativeStyle: draft.negativeStyle,
      nullDisplay: draft.nullDisplay,
    },
  };
}

export interface DraftCheck {
  problems: string[];
  /** The validated request body; undefined while there are problems. */
  payload: CreateMeasure | undefined;
}

/**
 * Checks a draft the way the server will: the request schema, the cube relationships, the
 * aggregator registry, weight chains and editable levels. Every problem is an explanation.
 */
export function checkDraft(draft: MeasureDraft, context: MeasureContext): DraftCheck {
  const registry = context.registry ?? createAggregatorRegistry();
  const problems: string[] = [];
  const cube = context.cubes.find((candidate) => candidate.id === draft.cubeId);
  if (cube === undefined) {
    return { problems: ['Choose a cube.'], payload: undefined };
  }
  const time = timeDimensionOf(context.dimensions);
  if (time === undefined) {
    problems.push('Time has not been configured yet. Configure it under Admin › Time first.');
  }
  const body = draftToPayload(draft, context.attributeFormat === true);
  const parsed = (
    context.attributeFormat === true ? CreateAttributeMeasureSchema : CreateMeasureSchema
  ).safeParse(body);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      problems.push(
        issue.path.length === 0 ? issue.message : `${issue.path.join('.')}: ${issue.message}`,
      );
    }
  }
  const cubeMeasures = context.measures.filter((measure) => measure.cubeId === cube.id);
  const usesWeighted = [draft.defaultRule, ...draft.overrides.map((o) => o.rule)].includes(
    'weightedAverage',
  );
  const usesCustom = [draft.defaultRule, ...draft.overrides.map((o) => o.rule)].includes('custom');
  if (usesWeighted) {
    if (draft.weightMeasureId === '') {
      problems.push(
        cubeMeasures.filter((m) => m.id !== context.editingId).length === 0
          ? 'A weighted average needs another measure of this cube as its weight, and this cube has none yet. Create the weight measure first.'
          : 'Choose the weight measure for the weighted average.',
      );
    } else if (hasWeightCycle(draft.weightMeasureId, context)) {
      problems.push(
        'The weight measures form a cycle: the chosen weight is itself weighted by this measure.',
      );
    }
  }
  if (usesCustom) {
    if (registry.customKeys().length === 0) {
      problems.push('No custom aggregators are registered, so the Custom rule cannot be used.');
    } else if (draft.customAggregator === '') {
      problems.push('Choose the custom aggregator.');
    }
  }
  const dimensionIds = cubeDimensionIds(cube, context.dimensions);
  const overrideIds = draft.overrides.map((override) => override.dimensionId);
  if (new Set(overrideIds).size !== overrideIds.length) {
    problems.push('Each dimension can have only one override.');
  }
  if (overrideIds.some((id) => !dimensionIds.includes(id))) {
    problems.push('An override refers to a dimension that is not in this cube.');
  }
  if (draft.order !== undefined) {
    const complete =
      draft.order.length === dimensionIds.length &&
      dimensionIds.every((id) => draft.order?.includes(id));
    if (!complete) {
      problems.push('The evaluation order must list every dimension of the cube, and time, once.');
    }
  }
  const levelRestrictions =
    context.attributeFormat === true ? [] : Object.entries(draft.editableLevels);
  for (const [dimensionId, levelIds] of levelRestrictions) {
    const dimension = context.dimensions.find((candidate) => candidate.id === dimensionId);
    if (levelIds.some((id) => dimension?.levels?.every((level) => level.id !== id) ?? true)) {
      problems.push('An editable level does not belong to its dimension.');
    }
  }
  const sameCode = context.measures.find(
    (measure) => measure.code === draft.code.trim() && measure.id !== context.editingId,
  );
  if (sameCode !== undefined) {
    problems.push(`The code “${draft.code.trim()}” is already used by ${sameCode.name}.`);
  }

  if (parsed.success && time !== undefined) {
    const schema = createMeasureDefinitionSchema({
      cube,
      timeDimensionId: time.id,
      cubeMeasureIds: cubeMeasures.map((measure) => measure.id),
    });
    const candidate = schema.safeParse({
      id: context.editingId ?? '0',
      displayOrder: 0,
      ...parsed.data,
      spreadFallback: parsed.data.spreadFallback ?? 'equal',
    });
    if (!candidate.success) {
      for (const issue of candidate.error.issues) {
        problems.push(issue.message);
      }
    }
    for (const issue of validateAggregation(parsed.data.aggregation, registry, {
      editable: draft.editable,
    })) {
      problems.push(issue.message);
    }
  }
  const unique = [...new Set(problems)];
  return {
    problems: unique,
    payload: unique.length === 0 && parsed.success ? parsed.data : undefined,
  };
}

function hasWeightCycle(weightId: string, context: MeasureContext): boolean {
  const byId = new Map(context.measures.map((measure) => [measure.id, measure]));
  const seen = new Set<string>();
  let next: string | undefined = weightId;
  while (next !== undefined && !seen.has(next)) {
    if (next === context.editingId) {
      return true;
    }
    seen.add(next);
    next = byId.get(next)?.aggregation.weightMeasureId;
  }
  return false;
}

/** How the engine will evaluate the measure, in words (tech spec §6.1). */
export function describeEvaluation(
  draft: MeasureDraft,
  cube: ReadCube | undefined,
  dimensions: readonly MeasureDimension[],
  registry: AggregatorRegistry = createAggregatorRegistry(),
): string[] {
  const time = timeDimensionOf(dimensions);
  if (cube === undefined || time === undefined) {
    return [];
  }
  const names = new Map(dimensions.map((dimension) => [dimension.id, dimension.name]));
  const aggregation = {
    default: draft.defaultRule,
    overrides: draft.overrides,
    ...(draft.order === undefined ? {} : { order: draft.order }),
    ...(draft.customAggregator === '' ? {} : { customAggregator: draft.customAggregator }),
  };
  const dims = { cubeDimensionIds: cube.dimensionIds, timeDimensionId: time.id };
  try {
    const plan = planEvaluation(aggregation, dims, registry);
    if (plan.mode === 'single-pass') {
      return [`Every dimension uses ${draft.defaultRule}, so the order does not matter.`];
    }
    return plan.steps.map(
      (step, index) =>
        `${index + 1}. ${names.get(step.dimensionId) ?? step.dimensionId}: ${step.rule}`,
    );
  } catch (error) {
    if (error instanceof AggregationConfigError) {
      return [];
    }
    throw error;
  }
}

export { effectiveRule, evaluationOrder };
