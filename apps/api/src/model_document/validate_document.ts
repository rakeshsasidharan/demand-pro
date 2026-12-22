import {
  MAX_DIMENSION_LEVELS,
  TIME_DIMENSION_LEVELS,
  validateMeasureAgainstCube,
  type MeasureDefinition,
} from '@demandpro/domain';
import { DuplicateError, ModelValidationError } from '../model/errors';
import {
  ID_KINDS,
  ModelDocumentSchema,
  numericId,
  type DocumentCube,
  type DocumentDimension,
  type ModelDocument,
} from './document';
import { indexModel, tupleKey, type LoadedModel } from './loaded_model';

/** The reserved code of the system root of every dimension. */
export const ROOT_CODE = 'ALL';

export interface DocumentIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

/** Collects issues; `at` builds paths from the part of the document being checked. */
class Issues {
  public readonly list: DocumentIssue[] = [];

  public add(path: readonly (string | number)[], message: string): void {
    this.list.push({ path, message });
  }
}

/**
 * Every rule of design §14.1 that holds on one document: the constraints and triggers of the
 * PostgreSQL schema. Throws with today's error shapes (§14.2):
 *
 * - `DuplicateError` (409) for a unique code, name or tuple, naming the field;
 * - `ModelValidationError` (422) for shape, reference and structure rules, with the issue paths.
 *
 * Shape comes first (nothing else can be checked on a malformed document), then uniqueness, then
 * references and structure, which are reported together. Returns the indexed model, so a caller
 * that goes on to `validateTransition` or to use the model does not index twice.
 */
export function validateDocument(document: ModelDocument): LoadedModel {
  checkShape(document);
  checkUnique(document);
  const model = indexModel(document);
  const issues = new Issues();
  checkIds(document, issues);
  checkDimensions(model, issues);
  checkCubes(model, issues);
  checkMeasures(model, issues);
  checkWorksheets(model, issues);
  checkScenarios(document, issues);
  if (issues.list.length > 0) {
    throw invalid(issues.list);
  }
  return model;
}

function invalid(issues: readonly DocumentIssue[]): ModelValidationError {
  const first = issues[0] as DocumentIssue;
  const more = issues.length > 1 ? ` (and ${String(issues.length - 1)} more)` : '';
  return new ModelValidationError(`${first.message}${more}`, { issues });
}

// --- Shape -------------------------------------------------------------------------------

function checkShape(document: ModelDocument): void {
  const parsed = ModelDocumentSchema.safeParse(document);
  if (!parsed.success) {
    throw invalid(
      parsed.error.issues.map((issue) => ({
        path: issue.path.map((part) => (typeof part === 'symbol' ? String(part) : part)),
        message: issue.message,
      })),
    );
  }
  const issues = new Issues();
  document.dimensions.forEach((dimension, d) => {
    const { members } = dimension;
    const length = members.ids.length;
    const columns: [string, readonly unknown[] | undefined][] = [
      ['codes', members.codes],
      ['names', members.names],
      ['parentIds', members.parentIds],
      ['levelIds', members.levelIds],
      ['sortOrders', members.sortOrders],
      ...Object.entries(members.attributes).map(([name, column]): [string, readonly unknown[]] => [
        `attributes.${name}`,
        column,
      ]),
    ];
    if (dimension.kind === 'time') {
      columns.push(
        ['startDates', members.startDates],
        ['endDates', members.endDates],
        ['statuses', members.statuses],
      );
    } else {
      for (const name of ['startDates', 'endDates', 'statuses'] as const) {
        if (members[name] !== undefined) {
          issues.add(
            ['dimensions', d, 'members', name],
            `dimension ${dimension.code}: dates and status are only for time members`,
          );
        }
      }
    }
    for (const [name, column] of columns) {
      if (column?.length !== length) {
        issues.add(
          ['dimensions', d, 'members', name],
          `dimension ${dimension.code}: column ${name} has ${String(column?.length ?? 0)} entries for ${String(length)} members`,
        );
      }
    }
  });
  document.cubes.forEach((cube, c) => {
    const { ids, members } = cube.intersections;
    if (members.length !== cube.dimensionIds.length) {
      issues.add(
        ['cubes', c, 'intersections', 'members'],
        `cube ${cube.code}: an intersection needs ${String(cube.dimensionIds.length)} members (one per dimension), got ${String(members.length)}`,
      );
    }
    members.forEach((column, position) => {
      if (column.length !== ids.length) {
        issues.add(
          ['cubes', c, 'intersections', 'members', position],
          `cube ${cube.code}: member column ${String(position)} has ${String(column.length)} entries for ${String(ids.length)} intersections`,
        );
      }
    });
  });
  if (issues.list.length > 0) {
    throw invalid(issues.list);
  }
}

// --- Uniqueness --------------------------------------------------------------------------

/** Throws a `DuplicateError` for the first repeated value. */
function assertUnique(values: Iterable<string>, field: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      throw new DuplicateError(`${field} "${value}" is already in use`);
    }
    seen.add(value);
  }
}

function checkUnique(document: ModelDocument): void {
  assertUnique(
    document.dimensions.map((d) => d.code),
    'dimension code',
  );
  for (const dimension of document.dimensions) {
    assertUnique(dimension.members.codes, `member code in dimension ${dimension.code}, code`);
    assertUnique(
      dimension.levels.map((level) => level.name),
      `level name in dimension ${dimension.code}, name`,
    );
    assertUnique(
      dimension.levels.map((level) => String(level.depth)),
      `level depth in dimension ${dimension.code}, depth`,
    );
  }
  assertUnique(
    document.cubes.map((c) => c.code),
    'cube code',
  );
  assertUnique(
    document.cubes.map((c) => c.name),
    'cube name',
  );
  assertUnique(
    document.measures.map((m) => m.code),
    'measure code',
  );
  assertUnique(
    document.scenarios.map((s) => s.code),
    'scenario code',
  );
  assertUnique(
    document.scenarios.map((s) => s.name),
    'scenario name',
  );
  assertUnique(
    document.worksheets.map((w) => w.name),
    'worksheet name',
  );
  for (const cube of document.cubes) {
    const { ids, members } = cube.intersections;
    const tuples = new Set<string>();
    for (let row = 0; row < ids.length; row += 1) {
      const key = tupleKey(members.map((column) => column[row] as string));
      if (tuples.has(key)) {
        throw new DuplicateError(
          `intersection "${key.replaceAll('|', ', ')}" is already in cube ${cube.code}`,
        );
      }
      tuples.add(key);
    }
  }
}

// --- Ids ---------------------------------------------------------------------------------

/** Ids are unique per kind, and every id lies below its counter, so none can be issued twice. */
function checkIds(document: ModelDocument, issues: Issues): void {
  const check = (
    kind: (typeof ID_KINDS)[number],
    ids: readonly string[],
    path: (index: number) => (string | number)[],
  ): void => {
    const seen = new Set<string>();
    ids.forEach((id, index) => {
      if (seen.has(id)) {
        issues.add(path(index), `${kind} id "${id}" is used twice`);
      }
      seen.add(id);
      const number = numericId(id);
      if (number === undefined || number >= document.nextId[kind]) {
        issues.add(
          path(index),
          `${kind} id "${id}" is not below the next ${kind} id ${String(document.nextId[kind])}`,
        );
      }
    });
  };
  check(
    'dimension',
    document.dimensions.map((d) => d.id),
    (i) => ['dimensions', i, 'id'],
  );
  document.dimensions.forEach((dimension, d) => {
    check('member', dimension.members.ids, (i) => ['dimensions', d, 'members', 'ids', i]);
  });
  // Level ids are unique across the model too: a level id alone names a depth.
  check(
    'level',
    document.dimensions.flatMap((d) => d.levels.map((level) => level.id)),
    () => ['dimensions'],
  );
  check(
    'cube',
    document.cubes.map((c) => c.id),
    (i) => ['cubes', i, 'id'],
  );
  document.cubes.forEach((cube, c) => {
    check('intersection', cube.intersections.ids, (i) => ['cubes', c, 'intersections', 'ids', i]);
  });
  check(
    'measure',
    document.measures.map((m) => m.id),
    (i) => ['measures', i, 'id'],
  );
  check(
    'worksheet',
    document.worksheets.map((w) => w.id),
    (i) => ['worksheets', i, 'id'],
  );
  check(
    'scenario',
    document.scenarios.map((s) => s.id),
    (i) => ['scenarios', i, 'id'],
  );
  // Members are unique across dimensions, as `memberById` relies on.
  const members = new Set<string>();
  document.dimensions.forEach((dimension, d) => {
    dimension.members.ids.forEach((id, row) => {
      if (members.has(id)) {
        issues.add(['dimensions', d, 'members', 'ids', row], `member id "${id}" is used twice`);
      }
      members.add(id);
    });
  });
  const intersections = new Set<string>();
  document.cubes.forEach((cube, c) => {
    cube.intersections.ids.forEach((id, row) => {
      if (intersections.has(id)) {
        issues.add(
          ['cubes', c, 'intersections', 'ids', row],
          `intersection id "${id}" is used twice`,
        );
      }
      intersections.add(id);
    });
  });
}

// --- Dimensions, levels and members ------------------------------------------------------

function checkDimensions(model: LoadedModel, issues: Issues): void {
  const { document } = model;
  const timeCount = document.dimensions.filter((d) => d.kind === 'time').length;
  if (timeCount > 1) {
    issues.add(['dimensions'], 'there can be only one time dimension');
  }
  document.dimensions.forEach((dimension, d) => {
    checkLevels(dimension, d, issues);
    checkMembers(model, dimension, d, issues);
  });
}

function checkLevels(dimension: DocumentDimension, d: number, issues: Issues): void {
  const { levels } = dimension;
  if (dimension.kind === 'time') {
    if (levels.length !== TIME_DIMENSION_LEVELS) {
      issues.add(
        ['dimensions', d, 'levels'],
        `the time dimension must have exactly ${String(TIME_DIMENSION_LEVELS)} levels`,
      );
    }
  } else if (levels.length < 1 || levels.length > MAX_DIMENSION_LEVELS) {
    issues.add(
      ['dimensions', d, 'levels'],
      `dimension ${dimension.code} must have between 1 and ${String(MAX_DIMENSION_LEVELS)} levels`,
    );
  }
  levels.forEach((level, index) => {
    if (level.depth > MAX_DIMENSION_LEVELS - 1) {
      issues.add(
        ['dimensions', d, 'levels', index, 'depth'],
        `level ${level.name} has depth ${String(level.depth)}, above the maximum ${String(MAX_DIMENSION_LEVELS - 1)}`,
      );
    }
    const previous = levels[index - 1];
    if (previous && level.depth <= previous.depth) {
      issues.add(
        ['dimensions', d, 'levels', index, 'depth'],
        'level depths must be strictly increasing from top to leaf',
      );
    }
  });
}

function checkMembers(
  model: LoadedModel,
  dimension: DocumentDimension,
  d: number,
  issues: Issues,
): void {
  const index = model.dimensions[d];
  if (index === undefined) {
    return;
  }
  const { members } = dimension;
  const base = ['dimensions', d, 'members'] as const;
  const time = dimension.kind === 'time';
  let roots = 0;
  for (let row = 0; row < members.ids.length; row += 1) {
    const code = members.codes[row] as string;
    const parentId = members.parentIds[row] ?? null;
    const levelId = members.levelIds[row] ?? null;
    const isRoot = parentId === null;
    if (isRoot) {
      roots += 1;
      if (code !== ROOT_CODE) {
        issues.add(
          [...base, 'parentIds', row],
          `member "${code}" has no parent: only the system root "${ROOT_CODE}" may be a root`,
        );
      }
      if (levelId !== null) {
        issues.add(
          [...base, 'levelIds', row],
          `the root of dimension ${dimension.code} has no level`,
        );
      }
    } else if (code === ROOT_CODE) {
      issues.add(
        [...base, 'codes', row],
        `the code "${ROOT_CODE}" is reserved for the system root`,
      );
    }

    if (time) {
      const start = members.startDates?.[row] ?? null;
      const end = members.endDates?.[row] ?? null;
      const status = members.statuses?.[row] ?? null;
      if (!isRoot && (start === null || end === null || status === null)) {
        issues.add(
          [...base, 'startDates', row],
          `time member "${code}" needs start_date, end_date and status`,
        );
      }
      if (isRoot && (start !== null || end !== null || status !== null)) {
        issues.add(
          [...base, 'startDates', row],
          `member "${code}": dates and status are only for time members`,
        );
      }
      if (start !== null && end !== null && start > end) {
        issues.add([...base, 'endDates', row], `time member "${code}" ends before it starts`);
      }
    }

    if (isRoot) {
      continue;
    }
    const parentRow = index.rowById.get(parentId);
    if (parentRow === undefined) {
      issues.add(
        [...base, 'parentIds', row],
        `member "${code}": parent ${parentId} is not a member of dimension ${dimension.code}`,
      );
      continue;
    }
    if (levelId === null || !index.depthByLevel.has(levelId)) {
      issues.add(
        [...base, 'levelIds', row],
        `member "${code}": level ${levelId ?? 'none'} is not a level of dimension ${dimension.code}`,
      );
      continue;
    }
    // A child sits exactly one level below its parent; the root counts as depth -1. Depth grows
    // along every parent link, so a cycle is impossible.
    const parentLevel = members.levelIds[parentRow] ?? null;
    const parentDepth = parentLevel === null ? -1 : (index.depthByLevel.get(parentLevel) ?? -2);
    const ownDepth = index.depthByLevel.get(levelId) as number;
    if (ownDepth !== parentDepth + 1) {
      issues.add(
        [...base, 'levelIds', row],
        `member "${code}" is at level depth ${String(ownDepth)} but its parent is at depth ${String(parentDepth)}`,
      );
    }
  }
  if (roots !== 1) {
    issues.add(
      base,
      `dimension ${dimension.code} needs exactly one root member, found ${String(roots)}`,
    );
  }
}

// --- Cubes and intersections -------------------------------------------------------------

function checkCubes(model: LoadedModel, issues: Issues): void {
  const { document } = model;
  document.cubes.forEach((cube, c) => {
    const seen = new Set<string>();
    cube.dimensionIds.forEach((dimensionId, position) => {
      const dimensionIndex = model.dimensionIndexById.get(dimensionId);
      const path = ['cubes', c, 'dimensionIds', position];
      if (dimensionIndex === undefined) {
        issues.add(
          path,
          `cube ${cube.code} refers to dimension ${dimensionId}, which does not exist`,
        );
      } else if (document.dimensions[dimensionIndex]?.kind !== 'standard') {
        issues.add(
          path,
          `only standard dimensions can be part of a cube: time is implicit (dimension ${dimensionId})`,
        );
      }
      if (seen.has(dimensionId)) {
        issues.add(path, `dimension "${dimensionId}" is listed more than once`);
      }
      seen.add(dimensionId);
    });
    checkIntersections(model, cube, c, issues);
  });
}

function checkIntersections(
  model: LoadedModel,
  cube: DocumentCube,
  c: number,
  issues: Issues,
): void {
  const { ids, members } = cube.intersections;
  // An intersection has one leaf member per cube dimension, in cube order.
  cube.dimensionIds.forEach((dimensionId, position) => {
    const dimensionIndex = model.dimensionIndexById.get(dimensionId);
    const column = members[position];
    if (dimensionIndex === undefined || column === undefined) {
      return;
    }
    const index = model.dimensions[dimensionIndex];
    for (let row = 0; row < ids.length; row += 1) {
      const memberId = column[row] as string;
      const memberRow = index?.rowById.get(memberId);
      if (memberRow === undefined || (index?.childCount[memberRow] ?? 0) > 0) {
        issues.add(
          ['cubes', c, 'intersections', 'members', position, row],
          `intersection member ${memberId} is not a leaf member of the cube dimension at its position`,
        );
      }
    }
  });
}

// --- Measures ----------------------------------------------------------------------------

function checkMeasures(model: LoadedModel, issues: Issues): void {
  const { document } = model;
  const timeDimension = document.dimensions.find((d) => d.kind === 'time');
  const byCube = new Map<string, MeasureDefinition[]>();
  for (const measure of document.measures) {
    const list = byCube.get(measure.cubeId) ?? [];
    list.push(measure);
    byCube.set(measure.cubeId, list);
  }
  document.measures.forEach((measure, m) => {
    const cubeIndex = model.cubeById.get(measure.cubeId);
    const cube = cubeIndex === undefined ? undefined : document.cubes[cubeIndex];
    if (cube === undefined) {
      issues.add(
        ['measures', m, 'cubeId'],
        `measure ${measure.code} belongs to a cube that does not exist`,
      );
      return;
    }
    const siblings = byCube.get(cube.id) ?? [];
    const found = validateMeasureAgainstCube(measure, {
      cube,
      timeDimensionId: timeDimension?.id ?? '',
      cubeMeasureIds: siblings.map((s) => s.id),
      cubeMeasures: siblings.filter((s) => s.id !== measure.id),
    });
    for (const issue of found) {
      issues.add(['measures', m, ...issue.path], `measure ${measure.code}: ${issue.message}`);
    }
    for (const [dimensionId, levelIds] of Object.entries(measure.editableLevels ?? {})) {
      const dimensionIndex = model.dimensionIndexById.get(dimensionId);
      const dimension =
        dimensionIndex === undefined ? undefined : document.dimensions[dimensionIndex];
      for (const levelId of levelIds) {
        if (dimension !== undefined && !dimension.levels.some((level) => level.id === levelId)) {
          issues.add(
            ['measures', m, 'editableLevels', dimensionId],
            `measure ${measure.code}: level ${levelId} is not a level of dimension ${dimension.code}`,
          );
        }
      }
    }
    checkWeightCycle(measure, siblings, m, issues);
  });
}

/** A weighted average's weight measure may itself be weighted, but never in a cycle. */
function checkWeightCycle(
  measure: MeasureDefinition,
  siblings: readonly MeasureDefinition[],
  m: number,
  issues: Issues,
): void {
  const byId = new Map(siblings.map((s) => [s.id, s]));
  const seen = new Set<string>([measure.id]);
  let next = measure.aggregation.weightMeasureId;
  while (next !== undefined) {
    if (seen.has(next)) {
      issues.add(
        ['measures', m, 'aggregation', 'weightMeasureId'],
        `measure ${measure.code}: the weight measures form a cycle`,
      );
      return;
    }
    seen.add(next);
    next = byId.get(next)?.aggregation.weightMeasureId;
  }
}

// --- Worksheets and scenarios ------------------------------------------------------------

function checkWorksheets(model: LoadedModel, issues: Issues): void {
  const { document } = model;
  const timeIndex = document.dimensions.findIndex((d) => d.kind === 'time');
  document.worksheets.forEach((worksheet, w) => {
    const dimensions: [string, readonly string[]][] = [
      ['rowDimensionIds', worksheet.rowDimensionIds],
      ['slicerDimensionIds', worksheet.slicerDimensionIds],
    ];
    for (const [field, ids] of dimensions) {
      ids.forEach((id, i) => {
        if (!model.dimensionIndexById.has(id)) {
          issues.add(
            ['worksheets', w, field, i],
            `worksheet "${worksheet.name}" refers to a dimension that does not exist`,
          );
        }
      });
    }
    worksheet.measureIds.forEach((id, i) => {
      if (!model.measureById.has(id)) {
        issues.add(
          ['worksheets', w, 'measureIds', i],
          `worksheet "${worksheet.name}" refers to a measure that does not exist`,
        );
      }
    });
    for (const field of ['startPeriodId', 'endPeriodId'] as const) {
      const ref = model.memberById.get(worksheet.horizon[field]);
      if (ref === undefined || ref.dimensionIndex !== timeIndex) {
        issues.add(
          ['worksheets', w, 'horizon', field],
          `the horizon of worksheet "${worksheet.name}" must use periods of the time dimension`,
        );
      }
    }
  });
}

function checkScenarios(document: ModelDocument, issues: Issues): void {
  const defaults = document.scenarios.filter((s) => s.isDefault);
  if (defaults.length > 1) {
    issues.add(['scenarios'], 'there can be only one default scenario');
  }
  document.scenarios.forEach((scenario, s) => {
    if (scenario.isDefault && scenario.status !== 'active') {
      issues.add(['scenarios', s, 'status'], 'the default scenario must be active');
    }
  });
}
