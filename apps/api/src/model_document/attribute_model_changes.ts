import { generateTimeMembers, validateTime, type TimeMember } from '@demandpro/calendar';
import {
  AttributeWorksheetSchema,
  MAX_GENERATED_INTERSECTIONS,
  validationIssues,
  type AttributeMeasure,
  type AttributeWorksheet,
  type CopyScenario,
  type CreateAttributeMeasure,
  type CreateAttributeWorksheet,
  type CreateCube,
  type CreateScenario,
  type GenerateIntersections,
  type TimeConfiguration,
  type UpdateAttributeMeasure,
  type UpdateAttributeWorksheet,
  type UpdateCube,
  type UpdateScenario,
} from '@demandpro/domain';
import type { ValueCounts } from '../event_log/value_counts';
import { ModelConstraintError, ModelValidationError, NotFoundError } from '../model/errors';
import type {
  CopyScenarioResult,
  CubeView,
  GenerateIntersectionsResult,
  ScenarioView,
  TimeConfigurationResult,
} from '../model/service_types';
import type { AttributeChange } from './attribute_changes';
import {
  allocateAttributeIds,
  type AttributeModelDocument,
  type StandardAttributeDimension,
  type TimeAttributeDimension,
  type TimeColumns,
} from './attribute_document';
import { dimensionChangeGuard, requireNoMeasures, requireStandardDimensions } from './cube_changes';
import type { DocumentCube } from './document';
import { diffFields } from './document_change';
import { tupleKey } from './loaded_model';
import {
  checkMeasure,
  cubeContext,
  measuresBrokenByDimensions,
  referenceBlocking,
  valueBlocking,
  type AggregatorRegistry,
} from './measure_changes';
import {
  deletedScenarios,
  newScenario,
  scenarioCopy,
  scenarioView,
  updatedScenarios,
} from './scenario_changes';
import {
  calendarStructureGuard,
  horizonShrinkError,
  normalised,
  structureOf,
} from './time_changes';

/**
 * The admin changes to cubes, measures, worksheets, scenarios and the time configuration on the
 * attribute document (tech spec §4.5, D27, D28). Each takes document N and returns N+1 in memory
 * with the same change record as its tree twin; the value guards (D16) run on the frozen counts,
 * and `validateAttributeDocument` and `validateAttributeTransition` run afterwards, in `prepare`.
 */

function unchanged<T>(document: AttributeModelDocument, result: T): AttributeChange<T> {
  return { result, document, change: undefined };
}

// --- Cubes ---------------------------------------------------------------------------------

function cubeIndex(document: AttributeModelDocument, id: string): number {
  const index = document.cubes.findIndex((cube) => cube.id === id);
  if (index < 0) {
    throw new NotFoundError('Cube', id);
  }
  return index;
}

function cubeView(cube: DocumentCube): CubeView {
  return { id: cube.id, code: cube.code, name: cube.name, dimensionIds: [...cube.dimensionIds] };
}

function withCube(
  document: AttributeModelDocument,
  index: number,
  cube: DocumentCube,
): AttributeModelDocument {
  return {
    ...document,
    cubes: document.cubes.map((existing, at) => (at === index ? cube : existing)),
  };
}

function cubeMeasures(document: AttributeModelDocument, cubeId: string): AttributeMeasure[] {
  return document.measures
    .filter((measure) => measure.cubeId === cubeId)
    .sort((a, b) => Number(a.id) - Number(b.id));
}

export function createCube(
  document: AttributeModelDocument,
  input: CreateCube,
): AttributeChange<CubeView> {
  requireStandardDimensions(document, input.dimensionIds);
  const allocated = allocateAttributeIds(document, 'cube', 1);
  const id = allocated.ids[0] as string;
  const cube: DocumentCube = {
    id,
    code: input.code,
    name: input.name,
    dimensionIds: [...input.dimensionIds],
    intersections: { ids: [], members: input.dimensionIds.map(() => []) },
  };
  return {
    result: cubeView(cube),
    document: { ...allocated.document, cubes: [...document.cubes, cube] },
    change: {
      entity: 'cube',
      entityId: id,
      action: 'create',
      summary: { code: input.code, name: input.name, dimensionIds: input.dimensionIds },
    },
  };
}

/**
 * Renames a cube or changes its dimensions. Intersections name one main item per dimension, so
 * the dimensions of a cube with intersections cannot change (D16); without intersections the
 * cube holds no values, and only its measures' definitions are checked.
 */
export function updateCube(
  document: AttributeModelDocument,
  id: string,
  input: UpdateCube,
): AttributeChange<CubeView> {
  const index = cubeIndex(document, id);
  const before = document.cubes[index] as DocumentCube;
  const dimensionIds = input.dimensionIds ?? before.dimensionIds;
  const dimensionsChanged = dimensionIds.join('|') !== before.dimensionIds.join('|');
  const intersections = before.intersections.ids.length;
  if (dimensionsChanged && intersections === 0) {
    requireStandardDimensions(document, dimensionIds);
    const broken = measuresBrokenByDimensions(document, id, dimensionIds);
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
    return unchanged(document, cubeView(before));
  }
  return {
    result: cubeView(next),
    document: withCube(document, index, next),
    change: { entity: 'cube', entityId: id, action: 'update', summary: { changes } },
    ...(dimensionsChanged && intersections > 0
      ? { guard: dimensionChangeGuard(before, dimensionIds, cubeMeasures(document, id)) }
      : {}),
  };
}

/** A cube can be deleted while it has no measures; its (value-less) intersections go with it. */
export function deleteCube(document: AttributeModelDocument, id: string): AttributeChange<null> {
  const index = cubeIndex(document, id);
  const cube = document.cubes[index] as DocumentCube;
  requireNoMeasures(cube, document.measures);
  return {
    result: null,
    document: { ...document, cubes: document.cubes.filter((_, at) => at !== index) },
    change: {
      entity: 'cube',
      entityId: id,
      action: 'delete',
      summary: { code: cube.code, name: cube.name },
    },
  };
}

/**
 * Creates every combination of the selected main items (D17), one list per cube dimension in
 * cube order; combinations the cube already has are kept as they are.
 */
export function generateIntersections(
  document: AttributeModelDocument,
  cubeId: string,
  input: GenerateIntersections,
): AttributeChange<GenerateIntersectionsResult> {
  const index = cubeIndex(document, cubeId);
  const cube = document.cubes[index] as DocumentCube;
  if (input.selections.length !== cube.dimensionIds.length) {
    throw new ModelValidationError(
      `selections needs one list per cube dimension (${cube.dimensionIds.length}), got ${input.selections.length}`,
    );
  }
  let combinations = 1;
  const items: string[][] = [];
  for (const [position, dimensionId] of cube.dimensionIds.entries()) {
    const dimension = document.dimensions.find(
      (candidate): candidate is StandardAttributeDimension =>
        candidate.id === dimensionId && candidate.kind === 'standard',
    );
    const rows = new Map((dimension?.mainItems.ids ?? []).map((id, row) => [id, row]));
    const selected = [...new Set(input.selections[position] ?? [])];
    const missing = selected.find((id) => !rows.has(id));
    if (missing !== undefined) {
      throw new ModelValidationError(
        `selections[${position}]: ${missing} is not a main item of dimension ${dimension?.code ?? dimensionId}`,
      );
    }
    selected.sort((a, b) => (rows.get(a) as number) - (rows.get(b) as number));
    items.push(selected);
    combinations *= selected.length;
    if (combinations > MAX_GENERATED_INTERSECTIONS) {
      throw new ModelValidationError(
        `The selection describes more than ${MAX_GENERATED_INTERSECTIONS.toLocaleString('en-US')} combinations: select fewer main items`,
      );
    }
  }

  const { ids, members } = cube.intersections;
  const existing = new Set<string>();
  for (let row = 0; row < ids.length; row += 1) {
    existing.add(tupleKey(members.map((column) => column[row] as string)));
  }
  const fresh: string[][] = [];
  const tuple: string[] = [];
  const walk = (position: number): void => {
    if (position === items.length) {
      if (!existing.has(tupleKey(tuple))) {
        fresh.push([...tuple]);
      }
      return;
    }
    for (const id of items[position] as string[]) {
      tuple[position] = id;
      walk(position + 1);
    }
  };
  walk(0);
  const created = fresh.length;
  const result = { combinations, created, alreadyExisting: combinations - created };
  if (created === 0) {
    return unchanged(document, result);
  }
  const allocated = allocateAttributeIds(document, 'intersection', created);
  const next: DocumentCube = {
    ...cube,
    intersections: {
      ids: [...ids, ...allocated.ids],
      members: members.map((column, position) => [
        ...column,
        ...fresh.map((combination) => combination[position] as string),
      ]),
    },
  };
  return {
    result,
    document: withCube(allocated.document, index, next),
    change: {
      entity: 'intersection',
      entityId: cubeId,
      action: 'generate',
      summary: { cubeId, ...result },
    },
  };
}

// --- Measures ------------------------------------------------------------------------------

function measureIndex(document: AttributeModelDocument, id: string): number {
  const index = document.measures.findIndex((measure) => measure.id === id);
  if (index < 0) {
    throw new NotFoundError('Measure', id);
  }
  return index;
}

function withMeasures(
  document: AttributeModelDocument,
  measures: AttributeMeasure[],
): AttributeModelDocument {
  return { ...document, measures };
}

/** Adding a measure is always allowed (D16); its definition is checked against its cube. */
export function createMeasure(
  document: AttributeModelDocument,
  input: CreateAttributeMeasure,
  isRegistered: AggregatorRegistry,
): AttributeChange<AttributeMeasure> {
  const context = cubeContext(document, input.cubeId);
  const allocated = allocateAttributeIds(document, 'measure', 1);
  const id = allocated.ids[0] as string;
  const measure: AttributeMeasure = {
    id,
    code: input.code,
    name: input.name,
    cubeId: input.cubeId,
    displayOrder:
      input.displayOrder ?? Math.max(0, ...context.measures.map((m) => m.displayOrder)) + 1,
    aggregation: input.aggregation,
    editable: input.editable ?? false,
    spreadFallback: input.spreadFallback ?? 'equal',
    ...(input.validation === undefined ? {} : { validation: input.validation }),
    ...(input.override === undefined ? {} : { override: input.override }),
    numberFormat: input.numberFormat,
  };
  checkMeasure(document, { ...measure, id: '0' }, context, isRegistered);
  return {
    result: measure,
    document: withMeasures(allocated.document, [...document.measures, measure]),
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

/**
 * Changes a measure's definition. A move to another cube changes its dimensions, so it is blocked
 * while the measure has values or another measure uses it as its weight or baseline (D16).
 */
export function updateMeasure(
  document: AttributeModelDocument,
  id: string,
  input: UpdateAttributeMeasure,
  isRegistered: AggregatorRegistry,
): AttributeChange<AttributeMeasure> {
  const index = measureIndex(document, id);
  const before = document.measures[index] as AttributeMeasure;
  const merged: AttributeMeasure = {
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
  const check = (): void => {
    checkMeasure(document, merged, cubeContext(document, merged.cubeId), isRegistered);
  };
  if (!moved) {
    check();
  }
  const changes = diffFields(
    before as unknown as Record<string, unknown>,
    merged as unknown as Record<string, unknown>,
  );
  if (Object.keys(changes).length === 0) {
    return unchanged(document, before);
  }
  const references = moved ? referenceBlocking(document, before) : [];
  return {
    result: merged,
    document: withMeasures(
      document,
      document.measures.map((measure, at) => (at === index ? merged : measure)),
    ),
    change: { entity: 'measure', entityId: id, action: 'update', summary: { changes } },
    ...(moved
      ? {
          guard: (counts: ValueCounts) => {
            const blocking = [...valueBlocking(counts, before), ...references];
            if (blocking.length > 0) {
              throw new ModelConstraintError(
                `Measure ${before.code} cannot move to another cube (its dimensions would change)`,
                blocking,
              );
            }
            check();
          },
        }
      : {}),
  };
}

/**
 * Deletes a measure once it holds no values (a measure whose cells were all cleared holds none),
 * no measure uses it as its weight or baseline, and no worksheet shows it (D16).
 */
export function deleteMeasure(document: AttributeModelDocument, id: string): AttributeChange<null> {
  const index = measureIndex(document, id);
  const measure = document.measures[index] as AttributeMeasure;
  const references = referenceBlocking(document, measure);
  const worksheets = document.worksheets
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
      document,
      document.measures.filter((_, at) => at !== index),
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

// --- Worksheets ----------------------------------------------------------------------------

/** The deepest time level a worksheet can open at: 4 is the week (D3). */
const DEEPEST_TIME_DEPTH = 4;

function worksheetIndex(document: AttributeModelDocument, id: string): number {
  const index = document.worksheets.findIndex((worksheet) => worksheet.id === id);
  if (index < 0) {
    throw new NotFoundError('Worksheet', id);
  }
  return index;
}

function timeDimensionOf(document: AttributeModelDocument): TimeAttributeDimension | undefined {
  return document.dimensions.find(
    (dimension): dimension is TimeAttributeDimension => dimension.kind === 'time',
  );
}

/**
 * Checks a worksheet against the model (§4.2, D28): its row attributes are distinct attributes
 * or main items of dimensions of its cubes, one cube has every row dimension, its measures and
 * periods exist, and its default depths fit its rows and the time levels.
 */
function checkWorksheet(document: AttributeModelDocument, worksheet: AttributeWorksheet): void {
  const issues: { path: string; message: string }[] = [];
  const parsed = AttributeWorksheetSchema.safeParse(worksheet);
  if (!parsed.success) {
    issues.push(...validationIssues(parsed.error));
  }
  if (worksheet.defaultView.timeDepth > DEEPEST_TIME_DEPTH) {
    issues.push({
      path: 'defaultView.timeDepth',
      message: 'depth 4 is the deepest time level (week)',
    });
  }

  const dimensions = new Map(document.dimensions.map((dimension) => [dimension.id, dimension]));
  worksheet.rows.forEach((row, at) => {
    const dimension = dimensions.get(row.dimensionId);
    if (dimension === undefined) {
      issues.push({
        path: `rows[${at}].dimensionId`,
        message: `dimension "${row.dimensionId}" does not exist`,
      });
    } else if (dimension.kind === 'time') {
      issues.push({
        path: `rows[${at}].dimensionId`,
        message: 'the time dimension is always the column axis (D28)',
      });
    } else if (
      row.attributeId !== dimension.mainItem.attributeId &&
      !dimension.attributes.some((attribute) => attribute.id === row.attributeId)
    ) {
      issues.push({
        path: `rows[${at}].attributeId`,
        message: `"${row.attributeId}" is neither an attribute nor the main item of dimension ${dimension.code}`,
      });
    }
  });

  const measures = new Map(document.measures.map((measure) => [measure.id, measure]));
  const cubeIds = new Set<string>();
  worksheet.measureIds.forEach((id, at) => {
    const measure = measures.get(id);
    if (measure === undefined) {
      issues.push({ path: `measureIds[${at}]`, message: `measure "${id}" does not exist` });
    } else {
      cubeIds.add(measure.cubeId);
    }
  });
  const cubes = document.cubes.filter((cube) => cubeIds.has(cube.id));
  const rowDimensionIds = [...new Set(worksheet.rows.map((row) => row.dimensionId))];
  if (cubes.length > 0) {
    for (const dimensionId of rowDimensionIds) {
      if (
        dimensions.has(dimensionId) &&
        !cubes.some((cube) => cube.dimensionIds.includes(dimensionId))
      ) {
        issues.push({
          path: 'rows',
          message: `dimension ${dimensions.get(dimensionId)?.code ?? dimensionId} is in none of the worksheet's cubes`,
        });
      }
    }
    if (!cubes.some((cube) => rowDimensionIds.every((id) => cube.dimensionIds.includes(id)))) {
      issues.push({ path: 'rows', message: 'no cube of the worksheet has every row dimension' });
    }
  }

  const time = timeDimensionOf(document);
  const period = (id: string): { start: string; end: string } | undefined => {
    const row = time === undefined ? -1 : time.members.ids.indexOf(id);
    return row < 0 || time === undefined
      ? undefined
      : {
          start: time.members.startDates[row] as string,
          end: time.members.endDates[row] as string,
        };
  };
  const start = period(worksheet.horizon.startPeriodId);
  const end = period(worksheet.horizon.endPeriodId);
  if (start === undefined) {
    issues.push({
      path: 'horizon.startPeriodId',
      message: `period "${worksheet.horizon.startPeriodId}" does not exist`,
    });
  }
  if (end === undefined) {
    issues.push({
      path: 'horizon.endPeriodId',
      message: `period "${worksheet.horizon.endPeriodId}" does not exist`,
    });
  }
  if (start !== undefined && end !== undefined && start.start > end.end) {
    issues.push({ path: 'horizon', message: 'the horizon ends before it starts' });
  }

  if (issues.length > 0) {
    const first = issues[0];
    throw new ModelValidationError(
      `Invalid worksheet: ${first?.path === '' ? '' : `${first?.path}: `}${first?.message}`,
      issues,
    );
  }
}

function withWorksheets(
  document: AttributeModelDocument,
  worksheets: AttributeWorksheet[],
): AttributeModelDocument {
  return { ...document, worksheets };
}

export function createWorksheet(
  document: AttributeModelDocument,
  input: CreateAttributeWorksheet,
): AttributeChange<AttributeWorksheet> {
  const allocated = allocateAttributeIds(document, 'worksheet', 1);
  const id = allocated.ids[0] as string;
  const worksheet: AttributeWorksheet = {
    id,
    name: input.name,
    rows: input.rows.map((row) => ({ ...row })),
    measureIds: [...input.measureIds],
    horizon: { ...input.horizon },
    defaultView: { ...input.defaultView },
    hideNonDimensionedMeasures: input.hideNonDimensionedMeasures ?? false,
  };
  checkWorksheet(document, worksheet);
  return {
    result: worksheet,
    document: withWorksheets(allocated.document, [...document.worksheets, worksheet]),
    change: {
      entity: 'worksheet',
      entityId: id,
      action: 'create',
      summary: { name: worksheet.name, measures: worksheet.measureIds.length },
    },
  };
}

export function updateWorksheet(
  document: AttributeModelDocument,
  id: string,
  input: UpdateAttributeWorksheet,
): AttributeChange<AttributeWorksheet> {
  const index = worksheetIndex(document, id);
  const before = document.worksheets[index] as AttributeWorksheet;
  const merged: AttributeWorksheet = {
    id,
    name: input.name ?? before.name,
    rows: input.rows ?? before.rows,
    measureIds: input.measureIds ?? before.measureIds,
    horizon: input.horizon ?? before.horizon,
    defaultView: input.defaultView ?? before.defaultView,
    hideNonDimensionedMeasures:
      input.hideNonDimensionedMeasures ?? before.hideNonDimensionedMeasures,
  };
  const changes = diffFields(
    before as unknown as Record<string, unknown>,
    merged as unknown as Record<string, unknown>,
  );
  if (Object.keys(changes).length === 0) {
    return unchanged(document, before);
  }
  checkWorksheet(document, merged);
  return {
    result: merged,
    document: withWorksheets(
      document,
      document.worksheets.map((worksheet, at) => (at === index ? merged : worksheet)),
    ),
    change: { entity: 'worksheet', entityId: id, action: 'update', summary: { changes } },
  };
}

export function deleteWorksheet(
  document: AttributeModelDocument,
  id: string,
): AttributeChange<null> {
  const index = worksheetIndex(document, id);
  const worksheet = document.worksheets[index] as AttributeWorksheet;
  return {
    result: null,
    document: withWorksheets(
      document,
      document.worksheets.filter((_, at) => at !== index),
    ),
    change: {
      entity: 'worksheet',
      entityId: id,
      action: 'delete',
      summary: { name: worksheet.name },
    },
  };
}

// --- Scenarios -----------------------------------------------------------------------------

/** A new, empty scenario: its genesis comes in the switch. The first one is the default (D7). */
export function createScenario(
  document: AttributeModelDocument,
  input: CreateScenario,
): AttributeChange<ScenarioView> {
  const allocated = allocateAttributeIds(document, 'scenario', 1);
  const id = allocated.ids[0] as string;
  const { scenario, change } = newScenario(document.scenarios, id, input);
  return {
    result: scenarioView(scenario),
    document: { ...allocated.document, scenarios: [...document.scenarios, scenario] },
    change,
    newScenario: { scenarioId: id },
  };
}

export function updateScenario(
  document: AttributeModelDocument,
  id: string,
  input: UpdateScenario,
): AttributeChange<ScenarioView> {
  const updated = updatedScenarios(document.scenarios, id, input);
  if (updated.next === undefined) {
    return unchanged(document, scenarioView(updated.before));
  }
  return {
    result: scenarioView(updated.next),
    document: { ...document, scenarios: updated.scenarios },
    change: updated.change,
  };
}

/** Deletes a scenario that is neither the default nor the baseline (#223). */
export function deleteScenario(
  document: AttributeModelDocument,
  id: string,
): AttributeChange<null> {
  const deleted = deletedScenarios(document.scenarios, id);
  return {
    result: null,
    document: { ...document, scenarios: deleted.scenarios },
    change: deleted.change,
  };
}

/** A scenario holding an exact copy of another's values and holds (D23); never the default. */
export function copyScenario(
  document: AttributeModelDocument,
  sourceId: string,
  input: CopyScenario,
): AttributeChange<CopyScenarioResult> {
  const allocated = allocateAttributeIds(document, 'scenario', 1);
  const copy = scenarioCopy(document.scenarios, sourceId, allocated.ids[0] as string, input);
  return {
    result: copy.result,
    document: { ...allocated.document, scenarios: [...document.scenarios, copy.scenario] },
    change: copy.change,
    newScenario: copy.newScenario,
  };
}

// --- Time ----------------------------------------------------------------------------------

/** The time columns with only the rows `keep` names. */
function keepTimeRows(columns: TimeColumns, keep: (row: number) => boolean): TimeColumns {
  const rows = columns.ids.flatMap((_, row) => (keep(row) ? [row] : []));
  const pick = <V>(column: readonly V[]): V[] => rows.map((row) => column[row] as V);
  return {
    ids: pick(columns.ids),
    codes: pick(columns.codes),
    names: pick(columns.names),
    parentIds: pick(columns.parentIds),
    levels: pick(columns.levels),
    sortOrders: pick(columns.sortOrders),
    startDates: pick(columns.startDates),
    endDates: pick(columns.endDates),
    statuses: pick(columns.statuses),
  };
}

/**
 * Applies a time configuration (D3, D13, D16). Extending the horizon adds periods and never
 * changes an existing id; the horizon never shrinks. The closed-through date re-derives period
 * status. A new calendar structure (type, fiscal year start, week start) regenerates every period
 * under fresh ids, and is blocked while values or worksheet horizons exist.
 */
export function updateTimeConfiguration(
  document: AttributeModelDocument,
  input: TimeConfiguration,
): AttributeChange<TimeConfigurationResult> {
  const generated = generateTimeMembers(input);
  const problems = validateTime(generated);
  if (problems.length > 0) {
    throw new ModelValidationError('The time configuration produces an invalid calendar', {
      issues: problems.slice(0, 20),
    });
  }
  const index = document.dimensions.findIndex((dimension) => dimension.kind === 'time');
  const dimension = document.dimensions[index];
  if (dimension?.kind !== 'time') {
    throw new ModelValidationError('The model has no time dimension');
  }
  const previous = document.time;
  const structureChanged = structureOf(previous) !== structureOf(input);
  if (
    dimension.members.ids.length > 0 &&
    (input.horizonStartYear > previous.horizonStartYear ||
      input.horizonEndYear < previous.horizonEndYear)
  ) {
    throw horizonShrinkError(previous);
  }
  const columns = keepTimeRows(dimension.members, () => !structureChanged);
  const removedMembers = structureChanged ? dimension.members.ids.length : 0;

  const known = new Map(columns.codes.map((code, row) => [code, row]));
  const missing = generated
    .filter((member) => !known.has(member.code))
    .sort((a, b) => a.levelIndex - b.levelIndex || a.sortOrder - b.sortOrder);
  const allocated = allocateAttributeIds(document, 'member', missing.length);
  const idByCode = new Map(columns.codes.map((code, row) => [code, columns.ids[row] as string]));
  missing.forEach((member: TimeMember, at) => {
    const id = allocated.ids[at] as string;
    idByCode.set(member.code, id);
    columns.ids.push(id);
    columns.codes.push(member.code);
    columns.names.push(member.name);
    columns.parentIds.push(
      member.parentId === undefined ? null : (idByCode.get(member.parentId) ?? null),
    );
    columns.levels.push(member.level);
    columns.sortOrders.push(member.sortOrder);
    columns.startDates.push(member.startDate);
    columns.endDates.push(member.endDate);
    columns.statuses.push(member.status);
  });

  let statusChanges = 0;
  for (const member of generated) {
    const row = known.get(member.code);
    if (row !== undefined && columns.statuses[row] !== member.status) {
      statusChanges += 1;
      columns.statuses[row] = member.status;
    }
  }

  const configuration = normalised(input);
  const fieldChanges = diffFields(
    previous as unknown as Record<string, unknown>,
    configuration as unknown as Record<string, unknown>,
  );
  const result: TimeConfigurationResult = {
    configuration,
    addedMembers: missing.length,
    removedMembers,
    statusChanges,
  };
  if (
    missing.length === 0 &&
    statusChanges === 0 &&
    removedMembers === 0 &&
    Object.keys(fieldChanges).length === 0
  ) {
    return unchanged(document, result);
  }
  const time: TimeAttributeDimension = { ...dimension, members: columns };
  return {
    result,
    document: {
      ...allocated.document,
      time: configuration,
      dimensions: document.dimensions.map((existing, at) => (at === index ? time : existing)),
    },
    change: {
      entity: 'time_configuration',
      entityId: '1',
      action: 'update',
      summary: {
        changes: fieldChanges,
        addedMembers: missing.length,
        removedMembers,
        statusChanges,
      },
    },
    ...(structureChanged ? { guard: calendarStructureGuard(document) } : {}),
  };
}
