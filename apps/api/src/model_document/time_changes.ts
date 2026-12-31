import { generateTimeMembers, validateTime, type TimeMember } from '@demandpro/calendar';
import type { BlockingData, TimeConfiguration } from '@demandpro/domain';
import type { ValueCounts } from '../event_log/value_counts';
import type { TimeConfigurationResult } from '../model/service_types';
import { ModelConstraintError, ModelValidationError } from '../model/errors';
import { allocateIds, type DocumentDimension, type MemberColumns } from './document';
import { diffFields, unchanged, withDimension, type DocumentChange } from './document_change';
import type { LoadedModel } from './loaded_model';

/**
 * Applies a time configuration to the model document (D3, D13, D16). The calendar is generated
 * additively: extending the horizon adds periods and never changes an existing id. Changing the
 * closed-through date only re-derives period status. Changing the calendar structure (type,
 * fiscal start or week start, which move every period) regenerates the periods under fresh ids,
 * and is blocked while values or worksheet horizons exist; the horizon can only grow.
 */

/** The parts of a time configuration that move every period: type, fiscal start, week start. */
export function structureOf(config: TimeConfiguration): string {
  return JSON.stringify([
    config.type,
    config.fiscalYearStart?.month ?? null,
    config.fiscalYearStart?.weekday ?? null,
    config.weekStartDay,
  ]);
}

/** The time configuration as stored, without the keys the input leaves out. */
export function normalised(config: TimeConfiguration): TimeConfiguration {
  return {
    type: config.type,
    ...(config.fiscalYearStart === undefined ? {} : { fiscalYearStart: config.fiscalYearStart }),
    weekStartDay: config.weekStartDay,
    horizonStartYear: config.horizonStartYear,
    horizonEndYear: config.horizonEndYear,
    ...(config.closedThrough === undefined ? {} : { closedThrough: config.closedThrough }),
  };
}

/** The columns with only the rows `keep` names, attributes included. */
function keepRows(columns: MemberColumns, keep: (row: number) => boolean): MemberColumns {
  const rows = columns.ids.flatMap((_, row) => (keep(row) ? [row] : []));
  const pick = <V>(column: readonly V[]): V[] => rows.map((row) => column[row] as V);
  return {
    ids: pick(columns.ids),
    codes: pick(columns.codes),
    names: pick(columns.names),
    parentIds: pick(columns.parentIds),
    levelIds: pick(columns.levelIds),
    sortOrders: pick(columns.sortOrders),
    attributes: Object.fromEntries(
      Object.entries(columns.attributes).map(([name, column]) => [name, pick(column)]),
    ),
    startDates: pick(columns.startDates ?? []),
    endDates: pick(columns.endDates ?? []),
    statuses: pick(columns.statuses ?? []),
  };
}

export function updateTimeConfiguration(
  model: LoadedModel,
  input: TimeConfiguration,
): DocumentChange<TimeConfigurationResult> {
  const generated = generateTimeMembers(input);
  const issues = validateTime(generated);
  if (issues.length > 0) {
    throw new ModelValidationError('The time configuration produces an invalid calendar', {
      issues: issues.slice(0, 20),
    });
  }
  const { document } = model;
  const previous = document.time;
  const dimensionIndex = document.dimensions.findIndex((d) => d.kind === 'time');
  const dimension = document.dimensions[dimensionIndex] as DocumentDimension;
  const structureChanged = structureOf(previous) !== structureOf(input);
  // Nothing is generated yet on an environment nobody configured: any horizon is a first one.
  const hasPeriods = dimension.members.ids.length > 1;
  if (
    !structureChanged &&
    hasPeriods &&
    (input.horizonStartYear > previous.horizonStartYear ||
      input.horizonEndYear < previous.horizonEndYear)
  ) {
    throw horizonShrinkError(previous);
  }

  const rootRow = dimension.members.parentIds.indexOf(null);
  const rootId = dimension.members.ids[rootRow] as string;
  const columns = structureChanged
    ? keepRows(dimension.members, (row) => row === rootRow)
    : keepRows(dimension.members, () => true);
  const removedMembers = structureChanged ? dimension.members.ids.length - 1 : 0;

  const known = new Map(columns.codes.map((code, row) => [code, row]));
  const missing = generated
    .filter((member) => !known.has(member.code))
    .sort((a, b) => a.levelIndex - b.levelIndex || a.sortOrder - b.sortOrder);
  const allocated = allocateIds(document, 'member', missing.length);
  const levels = [...dimension.levels].sort((a, b) => a.depth - b.depth);
  const idByCode = new Map(columns.codes.map((code, row) => [code, columns.ids[row] as string]));
  missing.forEach((member: TimeMember, at) => {
    const id = allocated.ids[at] as string;
    idByCode.set(member.code, id);
    columns.ids.push(id);
    columns.codes.push(member.code);
    columns.names.push(member.name);
    columns.parentIds.push(
      member.parentId === undefined ? rootId : (idByCode.get(member.parentId) ?? rootId),
    );
    columns.levelIds.push(levels[member.levelIndex]?.id ?? null);
    columns.sortOrders.push(member.sortOrder);
    columns.startDates?.push(member.startDate);
    columns.endDates?.push(member.endDate);
    columns.statuses?.push(member.status);
    for (const column of Object.values(columns.attributes)) {
      column.push(null);
    }
  });

  let statusChanges = 0;
  for (const member of generated) {
    const row = known.get(member.code);
    if (row !== undefined && columns.statuses?.[row] !== member.status) {
      statusChanges += 1;
      if (columns.statuses !== undefined) {
        columns.statuses[row] = member.status;
      }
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
    return unchanged(model, result);
  }
  const next = withDimension({ ...allocated.document, time: configuration }, dimensionIndex, {
    ...dimension,
    members: columns,
  });
  return {
    result,
    document: next,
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

/**
 * The D16 guard of a calendar structure change, in either format: it moves every period, so it
 * is refused while any measure has values or any worksheet has a horizon on today's periods.
 */
export function calendarStructureGuard(document: {
  readonly measures: readonly { readonly id: string; readonly code: string }[];
  readonly worksheets: readonly { readonly id: string; readonly name: string }[];
}): (counts: ValueCounts) => void {
  const worksheets: BlockingData[] = [...document.worksheets]
    .sort((a, b) => Number(a.id) - Number(b.id))
    .map((worksheet) => ({
      kind: 'worksheet',
      id: worksheet.id,
      count: 1,
      description: `worksheet "${worksheet.name}" has a horizon on the current calendar`,
    }));
  const measures = [...document.measures].sort((a, b) => Number(a.id) - Number(b.id));
  return (counts) => {
    const totals = counts.totals();
    const blocking: BlockingData[] = [];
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
    blocking.push(...worksheets);
    if (blocking.length > 0) {
      throw new ModelConstraintError(
        'The calendar type, fiscal year start and week start cannot change while values or worksheet horizons exist',
        blocking,
      );
    }
  };
}

/** The D16 answer to a horizon that would shrink: periods only ever get added. */
export function horizonShrinkError(previous: TimeConfiguration): ModelConstraintError {
  return new ModelConstraintError('The horizon can only be extended', [
    {
      kind: 'horizon',
      count: 1,
      description: `periods already exist for ${previous.horizonStartYear}–${previous.horizonEndYear}`,
    },
  ]);
}
