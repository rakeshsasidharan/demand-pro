import type { BlockingData } from '@demandpro/domain';
import type { ValueCounts } from '../event_log/value_counts';
import { ModelConstraintError, ModelValidationError } from '../model/errors';
import { ID_KINDS, numericId, type IdKind, type ModelDocument } from './document';
import type { LoadedModel } from './loaded_model';

/**
 * Whether going from `before` to `after` needs the value-count index (design §14.3). Only a
 * removed or moved measure, a changed cube dimension set, a changed calendar structure and a
 * removed intersection (a deleted member) read it; every other change skips the fetch.
 */
export function transitionNeedsCounts(before: LoadedModel, after: LoadedModel): boolean {
  return (
    removedOrMovedMeasures(before.document, after.document).length > 0 ||
    changedCubes(before.document, after.document).length > 0 ||
    calendarStructureChanged(before.document, after.document) ||
    removedIntersections(before, after).size > 0
  );
}

/**
 * The rules that compare model N with model N+1, which the PostgreSQL triggers enforced with
 * `OLD` and `NEW` (design §14.1), and the value guards of §14.3. `counts` holds the non-null
 * cells per measure and intersection, summed over the frozen scenarios; it is only read for
 * the changes `transitionNeedsCounts` names.
 *
 * Throws `ModelValidationError` (422) when the two documents do not follow one another, and
 * `ModelConstraintError` (409) listing everything that blocks the change, as today.
 */
export function validateTransition(
  before: LoadedModel,
  after: LoadedModel,
  counts: ValueCounts,
): void {
  checkSequence(before.document, after.document);
  const blocking: BlockingData[] = [];
  checkStructure(before, after, blocking);
  checkValueGuards(before, after, counts, blocking);
  if (blocking.length > 0) {
    const first = blocking[0] as BlockingData;
    const more = blocking.length > 1 ? ` (and ${String(blocking.length - 1)} more)` : '';
    throw new ModelConstraintError(`${first.description}${more}`, blocking);
  }
}

// --- Sequence and ids --------------------------------------------------------------------

function checkSequence(before: ModelDocument, after: ModelDocument): void {
  if (after.modelVersion !== before.modelVersion + 1) {
    throw new ModelValidationError(
      `model version ${String(after.modelVersion)} does not follow ${String(before.modelVersion)}`,
    );
  }
  for (const kind of ID_KINDS) {
    if (after.nextId[kind] < before.nextId[kind]) {
      throw new ModelValidationError(
        `the next ${kind} id went back from ${String(before.nextId[kind])} to ${String(after.nextId[kind])}`,
      );
    }
  }
  // An id that is new in `after` must come from the counter of `before`, so none is reused.
  const known = idsByKind(before);
  const fresh = idsByKind(after);
  for (const kind of ID_KINDS) {
    for (const id of fresh[kind]) {
      const number = numericId(id);
      if (!known[kind].has(id) && number !== undefined && number < before.nextId[kind]) {
        throw new ModelValidationError(
          `${kind} id ${id} was issued before and cannot be used again`,
        );
      }
    }
  }
}

function idsByKind(document: ModelDocument): Record<IdKind, Set<string>> {
  return {
    dimension: new Set(document.dimensions.map((d) => d.id)),
    level: new Set(document.dimensions.flatMap((d) => d.levels.map((l) => l.id))),
    member: new Set(document.dimensions.flatMap((d) => d.members.ids)),
    cube: new Set(document.cubes.map((c) => c.id)),
    intersection: new Set(document.cubes.flatMap((c) => c.intersections.ids)),
    measure: new Set(document.measures.map((m) => m.id)),
    worksheet: new Set(document.worksheets.map((w) => w.id)),
    scenario: new Set(document.scenarios.map((s) => s.id)),
  };
}

// --- Structure ---------------------------------------------------------------------------

function blocked(
  kind: string,
  description: string,
  extra: { id?: string; code?: string; count?: number } = {},
): BlockingData {
  return { kind, description, count: extra.count ?? 1, ...extra };
}

function checkStructure(before: LoadedModel, after: LoadedModel, blocking: BlockingData[]): void {
  const prior = before.document;
  const next = after.document;

  // A dimension's kind never changes.
  for (const dimension of next.dimensions) {
    const old = before.dimensionIndexById.get(dimension.id);
    const was = old === undefined ? undefined : prior.dimensions[old];
    if (was !== undefined && was.kind !== dimension.kind) {
      blocking.push(
        blocked('dimension', `the kind of dimension ${was.code} cannot change`, {
          id: was.id,
          code: was.code,
        }),
      );
    }
  }

  // A member never moves to another dimension.
  next.dimensions.forEach((dimension, d) => {
    dimension.members.ids.forEach((id, row) => {
      const was = before.memberById.get(id);
      if (was !== undefined && prior.dimensions[was.dimensionIndex]?.id !== dimension.id) {
        blocking.push(
          blocked('member', `member ${id} cannot move to another dimension`, {
            id,
            code: dimension.members.codes[row] as string,
          }),
        );
      }
      // A member with children keeps its level.
      if (was !== undefined && was.dimensionIndex >= 0) {
        const index = before.dimensions[was.dimensionIndex];
        const oldDimension = prior.dimensions[was.dimensionIndex];
        const oldLevel = oldDimension?.members.levelIds[was.row] ?? null;
        const newLevel = dimension.members.levelIds[row] ?? null;
        if (oldLevel !== newLevel && (index?.childCount[was.row] ?? 0) > 0) {
          blocking.push(
            blocked(
              'children',
              `member "${dimension.members.codes[row] as string}" has children, so its level cannot change`,
              {
                id,
                code: dimension.members.codes[row] as string,
                count: index?.childCount[was.row] ?? 1,
              },
            ),
          );
        }
      }
    });
    void d;
  });

  // A level's depth and dimension never change while it has members.
  const membersByLevel = new Map<string, number>();
  for (const dimension of prior.dimensions) {
    for (const levelId of dimension.members.levelIds) {
      if (levelId !== null) {
        membersByLevel.set(levelId, (membersByLevel.get(levelId) ?? 0) + 1);
      }
    }
  }
  const oldLevels = new Map(
    prior.dimensions.flatMap((d) => d.levels.map((l) => [l.id, { level: l, dimensionId: d.id }])),
  );
  for (const dimension of next.dimensions) {
    for (const level of dimension.levels) {
      const was = oldLevels.get(level.id);
      const members = membersByLevel.get(level.id) ?? 0;
      if (
        was !== undefined &&
        members > 0 &&
        (was.level.depth !== level.depth || was.dimensionId !== dimension.id)
      ) {
        // The blocking data of the PostgreSQL level reorder guard (#92).
        blocking.push(
          blocked('members', `level ${was.level.name} has ${String(members)} members`, {
            id: level.id,
            code: was.level.name,
            count: members,
          }),
        );
      }
    }
  }

  // A cube's dimensions are fixed once it has intersections.
  for (const { was } of changedCubes(prior, next)) {
    if (was.intersections.ids.length > 0) {
      blocking.push(
        blocked(
          'intersections',
          `cube ${was.code} has intersections, so its dimensions cannot change`,
          {
            id: was.id,
            code: was.code,
            count: was.intersections.ids.length,
          },
        ),
      );
    }
  }

  // The horizon only grows, once there are periods: before that it is a placeholder.
  if (
    (prior.dimensions.some((d) => d.kind === 'time' && d.members.ids.length > 1) &&
      next.time.horizonStartYear > prior.time.horizonStartYear) ||
    next.time.horizonEndYear < prior.time.horizonEndYear
  ) {
    blocking.push(
      blocked(
        'time_horizon',
        `the horizon ${String(prior.time.horizonStartYear)}–${String(prior.time.horizonEndYear)} can only grow`,
      ),
    );
  }

  // The calendar structure changes only with no worksheet horizons (values: below).
  if (calendarStructureChanged(prior, next) && prior.worksheets.length > 0) {
    blocking.push(
      blocked('worksheets', 'worksheets have horizons, so the calendar structure cannot change', {
        count: prior.worksheets.length,
      }),
    );
  }
}

interface ChangedCube {
  readonly was: ModelDocument['cubes'][number];
  readonly now: ModelDocument['cubes'][number];
}

function changedCubes(before: ModelDocument, after: ModelDocument): ChangedCube[] {
  const now = new Map(after.cubes.map((c) => [c.id, c]));
  const changed: ChangedCube[] = [];
  for (const was of before.cubes) {
    const next = now.get(was.id);
    if (next !== undefined && next.dimensionIds.join('|') !== was.dimensionIds.join('|')) {
      changed.push({ was, now: next });
    }
  }
  return changed;
}

/** What makes the calendar's weeks and periods: everything but the horizon and the closed date. */
function calendarStructureChanged(before: ModelDocument, after: ModelDocument): boolean {
  const key = (document: ModelDocument): string =>
    JSON.stringify([
      document.time.type,
      document.time.fiscalYearStart?.month ?? null,
      document.time.fiscalYearStart?.weekday ?? null,
      document.time.weekStartDay,
    ]);
  return key(before) !== key(after);
}

// --- Value guards ------------------------------------------------------------------------

function removedOrMovedMeasures(
  before: ModelDocument,
  after: ModelDocument,
): ModelDocument['measures'] {
  const now = new Map(after.measures.map((m) => [m.id, m]));
  return before.measures.filter((m) => {
    const next = now.get(m.id);
    return next === undefined || next.cubeId !== m.cubeId;
  });
}

/** Intersections of `before` that are not in `after`, by id. Reads the id columns only. */
function removedIntersections(before: LoadedModel, after: LoadedModel): Set<string> {
  const kept = new Set<string>();
  for (const cube of after.document.cubes) {
    for (const id of cube.intersections.ids) {
      kept.add(id);
    }
  }
  const removed = new Set<string>();
  for (const cube of before.document.cubes) {
    for (const id of cube.intersections.ids) {
      if (!kept.has(id)) {
        removed.add(id);
      }
    }
  }
  return removed;
}

function checkValueGuards(
  before: LoadedModel,
  after: LoadedModel,
  counts: ValueCounts,
  blocking: BlockingData[],
): void {
  const prior = before.document;
  const next = after.document;
  const totals = counts.totals();
  const codeOf = new Map(prior.measures.map((m) => [m.id, m.code]));

  // Measure delete or move to another cube.
  for (const measure of removedOrMovedMeasures(prior, next)) {
    const count = totals.get(measure.id) ?? 0;
    if (count > 0) {
      blocking.push(
        blocked('measure_values', `measure ${measure.code} has values`, {
          id: measure.id,
          code: measure.code,
          count,
        }),
      );
    }
  }

  // Cube dimension change: the values of the cube's measures.
  for (const { was } of changedCubes(prior, next)) {
    for (const measure of prior.measures.filter((m) => m.cubeId === was.id)) {
      const count = totals.get(measure.id) ?? 0;
      if (count > 0) {
        blocking.push(
          blocked('measure_values', `measure ${measure.code} of cube ${was.code} has values`, {
            id: measure.id,
            code: measure.code,
            count,
          }),
        );
      }
    }
  }

  // Calendar structure change: any value at all.
  if (calendarStructureChanged(prior, next)) {
    let total = 0;
    for (const count of totals.values()) {
      total += count;
    }
    if (total > 0) {
      blocking.push(
        blocked('values', 'the calendar structure cannot change while any measure has values', {
          count: total,
        }),
      );
    }
  }

  // Member delete: values on the intersections that went with the member's subtree.
  const removed = removedIntersections(before, after);
  if (removed.size > 0) {
    const perMeasure = counts.totalsWhere((id) => removed.has(id));
    for (const [measureId, count] of perMeasure) {
      blocking.push(
        blocked(
          'measure_values',
          `measure ${codeOf.get(measureId) ?? measureId} has values on removed intersections`,
          {
            id: measureId,
            ...(codeOf.has(measureId) ? { code: codeOf.get(measureId) } : {}),
            count,
          },
        ),
      );
    }
  }
}
