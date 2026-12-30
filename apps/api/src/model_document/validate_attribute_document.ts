import {
  BLANK_VALUE_CODE,
  MAIN_ITEM_ATTRIBUTE_CODE,
  MAX_ATTRIBUTES_PER_DIMENSION,
  MAX_WORKSHEET_ROW_ATTRIBUTES,
  validateMeasureAgainstCube,
  type BlockingData,
} from '@demandpro/domain';
import { DuplicateError, ModelConstraintError, ModelValidationError } from '../model/errors';
import {
  ATTRIBUTE_ID_KINDS,
  StoredAttributeDocumentSchema,
  encodeIndexColumn,
  type AttributeModelDocument,
  type StandardAttributeDimension,
  type TimeAttributeDimension,
} from './attribute_document';
import { numericId } from './document';
import { tupleKey } from './loaded_model';
import type { DocumentIssue } from './validate_document';

/**
 * The rules of tech spec §4.3 on one attribute document. Shape comes first, then uniqueness (a
 * `DuplicateError`, 409, naming the field), then references and structure, reported together as
 * one `ModelValidationError` (422) with the issue paths.
 */
export function validateAttributeDocument(document: AttributeModelDocument): void {
  checkShape(document);
  checkUnique(document);
  const issues: DocumentIssue[] = [];
  const add = (path: readonly (string | number)[], message: string): void => {
    issues.push({ path, message });
  };
  checkCounters(document, add);
  for (const [d, dimension] of document.dimensions.entries()) {
    if (dimension.kind === 'standard') {
      checkStandardDimension(dimension, d, add);
    }
  }
  checkTime(document, add);
  checkCubes(document, add);
  checkMeasures(document, add);
  checkWorksheets(document, add);
  checkScenarios(document, add);
  if (issues.length > 0) {
    throw invalid(issues);
  }
}

function invalid(issues: readonly DocumentIssue[]): ModelValidationError {
  const first = issues[0] as DocumentIssue;
  const more = issues.length > 1 ? ` (and ${String(issues.length - 1)} more)` : '';
  return new ModelValidationError(`${first.message}${more}`, { issues });
}

type Add = (path: readonly (string | number)[], message: string) => void;

// --- Shape -------------------------------------------------------------------------------

function checkShape(document: AttributeModelDocument): void {
  const stored = {
    ...document,
    dimensions: document.dimensions.map((dimension) =>
      dimension.kind === 'time'
        ? dimension
        : {
            ...dimension,
            mainItems: {
              ...dimension.mainItems,
              valueIndex: Object.fromEntries(
                Object.entries(dimension.mainItems.valueIndex).map(([id, column]) => [
                  id,
                  encodeIndexColumn(column),
                ]),
              ),
            },
          },
    ),
  };
  const parsed = StoredAttributeDocumentSchema.safeParse(stored);
  if (!parsed.success) {
    throw invalid(
      parsed.error.issues.map((issue) => ({
        path: issue.path.map((part) => (typeof part === 'symbol' ? String(part) : part)),
        message: issue.message,
      })),
    );
  }
  const issues: DocumentIssue[] = [];
  document.dimensions.forEach((dimension, d) => {
    if (dimension.kind === 'time') {
      const { members } = dimension;
      for (const [name, column] of Object.entries(members)) {
        if ((column as unknown[]).length !== members.ids.length) {
          issues.push({
            path: ['dimensions', d, 'members', name],
            message: `time column ${name} has ${String((column as unknown[]).length)} entries for ${String(members.ids.length)} members`,
          });
        }
      }
      return;
    }
    const { mainItems } = dimension;
    for (const name of ['codes', 'names', 'sortOrders'] as const) {
      if (mainItems[name].length !== mainItems.ids.length) {
        issues.push({
          path: ['dimensions', d, 'mainItems', name],
          message: `dimension ${dimension.code}: main item column ${name} has ${String(mainItems[name].length)} entries for ${String(mainItems.ids.length)} main items`,
        });
      }
    }
    dimension.attributes.forEach((attribute, a) => {
      const { values } = attribute;
      for (const name of ['codes', 'descriptions', 'sortOrders'] as const) {
        if (values[name].length !== values.ids.length) {
          issues.push({
            path: ['dimensions', d, 'attributes', a, 'values', name],
            message: `attribute ${attribute.code}: value column ${name} has ${String(values[name].length)} entries for ${String(values.ids.length)} values`,
          });
        }
      }
    });
  });
  if (issues.length > 0) {
    throw invalid(issues);
  }
}

// --- Uniqueness --------------------------------------------------------------------------

function assertUnique(values: Iterable<string>, field: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      throw new DuplicateError(`${field} "${value}" is already in use`);
    }
    seen.add(value);
  }
}

function checkUnique(document: AttributeModelDocument): void {
  assertUnique(
    document.dimensions.map((dimension) => dimension.code),
    'dimension code',
  );
  assertUnique(
    document.dimensions.map((dimension) => dimension.name),
    'dimension name',
  );
  const attributeIds: string[] = [];
  for (const dimension of document.dimensions) {
    if (dimension.kind === 'time') {
      assertUnique(dimension.members.codes, `member code in dimension ${dimension.code}, code`);
      continue;
    }
    const attributeCodes = dimension.attributes.map((attribute) => attribute.code);
    if (attributeCodes.includes(MAIN_ITEM_ATTRIBUTE_CODE)) {
      throw new DuplicateError(
        `attribute code "${MAIN_ITEM_ATTRIBUTE_CODE}" is reserved for the main item`,
      );
    }
    assertUnique(attributeCodes, `attribute code in dimension ${dimension.code}, code`);
    assertUnique(
      dimension.attributes.map((attribute) => attribute.name),
      `attribute name in dimension ${dimension.code}, name`,
    );
    assertUnique(dimension.mainItems.codes, `main item code in dimension ${dimension.code}, code`);
    for (const attribute of dimension.attributes) {
      assertUnique(attribute.values.codes, `value code in attribute ${attribute.code}, code`);
    }
    attributeIds.push(dimension.mainItem.attributeId, ...dimension.attributes.map((a) => a.id));
  }
  assertUnique(attributeIds, 'attribute id');
  assertUnique(
    document.cubes.map((cube) => cube.code),
    'cube code',
  );
  assertUnique(
    document.cubes.map((cube) => cube.name),
    'cube name',
  );
  assertUnique(
    document.measures.map((measure) => measure.code),
    'measure code',
  );
  assertUnique(
    document.scenarios.map((scenario) => scenario.code),
    'scenario code',
  );
  assertUnique(
    document.scenarios.map((scenario) => scenario.name),
    'scenario name',
  );
  assertUnique(
    document.worksheets.map((worksheet) => worksheet.name),
    'worksheet name',
  );
  for (const cube of document.cubes) {
    const tuples = new Set<string>();
    for (let row = 0; row < cube.intersections.ids.length; row += 1) {
      const key = tupleKey(cube.intersections.members.map((column) => column[row] as string));
      if (tuples.has(key)) {
        throw new DuplicateError(`intersection in cube ${cube.code} is already in use`);
      }
      tuples.add(key);
    }
  }
}

// --- Ids ---------------------------------------------------------------------------------

function checkCounters(document: AttributeModelDocument, add: Add): void {
  const used: Record<(typeof ATTRIBUTE_ID_KINDS)[number], string[]> = {
    dimension: document.dimensions.map((dimension) => dimension.id),
    attribute: [],
    value: [],
    member: [],
    cube: document.cubes.map((cube) => cube.id),
    intersection: document.cubes.flatMap((cube) => cube.intersections.ids),
    measure: document.measures.map((measure) => measure.id),
    worksheet: document.worksheets.map((worksheet) => worksheet.id),
    scenario: document.scenarios.map((scenario) => scenario.id),
  };
  for (const dimension of document.dimensions) {
    if (dimension.kind === 'time') {
      used.member.push(...dimension.members.ids);
    } else {
      used.member.push(...dimension.mainItems.ids);
      used.attribute.push(dimension.mainItem.attributeId);
      for (const attribute of dimension.attributes) {
        used.attribute.push(attribute.id);
        used.value.push(...attribute.values.ids);
      }
    }
  }
  const seen = new Map<string, Set<string>>();
  for (const kind of ATTRIBUTE_ID_KINDS) {
    const ids = new Set<string>();
    seen.set(kind, ids);
    for (const id of used[kind]) {
      if (ids.has(id)) {
        add(['nextId', kind], `${kind} id ${id} is used twice`);
      }
      ids.add(id);
      const number = numericId(id);
      if (number !== undefined && number >= document.nextId[kind]) {
        add(
          ['nextId', kind],
          `${kind} id ${id} is not below the counter ${String(document.nextId[kind])}`,
        );
      }
    }
  }
}

// --- Dimensions --------------------------------------------------------------------------

function checkStandardDimension(dimension: StandardAttributeDimension, d: number, add: Add): void {
  if (dimension.attributes.length > MAX_ATTRIBUTES_PER_DIMENSION) {
    add(
      ['dimensions', d, 'attributes'],
      `dimension ${dimension.code} has more than ${String(MAX_ATTRIBUTES_PER_DIMENSION)} attributes`,
    );
  }
  const items = dimension.mainItems.ids.length;
  const attributeIds = new Set(dimension.attributes.map((attribute) => attribute.id));
  for (const attributeId of Object.keys(dimension.mainItems.valueIndex)) {
    if (!attributeIds.has(attributeId)) {
      add(
        ['dimensions', d, 'mainItems', 'valueIndex', attributeId],
        `dimension ${dimension.code}: a value column names attribute ${attributeId}, which does not exist`,
      );
    }
  }
  dimension.attributes.forEach((attribute, a) => {
    const blank = attribute.values.codes.indexOf(BLANK_VALUE_CODE);
    if (blank < 0) {
      add(
        ['dimensions', d, 'attributes', a, 'values'],
        `attribute ${attribute.code} has no "${BLANK_VALUE_CODE}" value`,
      );
    }
    const column = dimension.mainItems.valueIndex[attribute.id];
    if (column === undefined) {
      add(
        ['dimensions', d, 'mainItems', 'valueIndex', attribute.id],
        `dimension ${dimension.code}: main items have no value column for attribute ${attribute.code}`,
      );
      return;
    }
    if (column.length !== items) {
      add(
        ['dimensions', d, 'mainItems', 'valueIndex', attribute.id],
        `dimension ${dimension.code}: the value column of attribute ${attribute.code} has ${String(column.length)} entries for ${String(items)} main items`,
      );
      return;
    }
    const listLength = attribute.values.ids.length;
    column.forEach((position, row) => {
      if (position < 0 || position >= listLength) {
        add(
          ['dimensions', d, 'mainItems', 'valueIndex', attribute.id, row],
          `main item ${dimension.mainItems.codes[row] ?? String(row)} has no value for attribute ${attribute.code}: every main item needs exactly one value from the list`,
        );
      }
    });
  });
}

function checkTime(document: AttributeModelDocument, add: Add): void {
  const times = document.dimensions
    .map((dimension, d) => ({ dimension, d }))
    .filter(
      (entry): entry is { dimension: TimeAttributeDimension; d: number } =>
        entry.dimension.kind === 'time',
    );
  if (times.length !== 1) {
    add(['dimensions'], 'there must be exactly one time dimension');
    return;
  }
  const { dimension, d } = times[0] as { dimension: TimeAttributeDimension; d: number };
  const { members } = dimension;
  const position = new Map(members.ids.map((id, row) => [id, row]));
  const levelNumber = { year: 0, quarter: 1, month: 2, week: 3 } as const;
  members.ids.forEach((id, row) => {
    const parentId = members.parentIds[row] ?? null;
    const level = members.levels[row] as keyof typeof levelNumber;
    if (parentId === null) {
      if (level !== 'year') {
        add(['dimensions', d, 'members', 'parentIds', row], `time member ${id} needs a parent`);
      }
      return;
    }
    const parentRow = position.get(parentId);
    if (parentRow === undefined) {
      add(
        ['dimensions', d, 'members', 'parentIds', row],
        `time member ${id} has a parent that does not exist`,
      );
    } else if (
      levelNumber[members.levels[parentRow] as keyof typeof levelNumber] !==
      levelNumber[level] - 1
    ) {
      add(
        ['dimensions', d, 'members', 'levels', row],
        `time member ${id} is not one level below its parent`,
      );
    }
    if ((members.startDates[row] as string) > (members.endDates[row] as string)) {
      add(['dimensions', d, 'members', 'endDates', row], `time member ${id} ends before it starts`);
    }
  });
}

// --- Cubes, measures, worksheets, scenarios -------------------------------------------------

function standardById(document: AttributeModelDocument): Map<string, StandardAttributeDimension> {
  return new Map(
    document.dimensions
      .filter((dimension): dimension is StandardAttributeDimension => dimension.kind === 'standard')
      .map((dimension) => [dimension.id, dimension]),
  );
}

function checkCubes(document: AttributeModelDocument, add: Add): void {
  const standard = standardById(document);
  document.cubes.forEach((cube, c) => {
    const { ids, members } = cube.intersections;
    if (members.length !== cube.dimensionIds.length) {
      add(
        ['cubes', c, 'intersections', 'members'],
        `cube ${cube.code}: an intersection needs ${String(cube.dimensionIds.length)} members (one per dimension), got ${String(members.length)}`,
      );
    }
    cube.dimensionIds.forEach((dimensionId, position) => {
      const dimension = standard.get(dimensionId);
      if (dimension === undefined) {
        add(
          ['cubes', c, 'dimensionIds', position],
          `cube ${cube.code} uses dimension ${dimensionId}, which is not a standard dimension`,
        );
        return;
      }
      const itemIds = new Set(dimension.mainItems.ids);
      const column = members[position] ?? [];
      if (column.length !== ids.length) {
        add(
          ['cubes', c, 'intersections', 'members', position],
          `cube ${cube.code}: member column ${String(position)} has ${String(column.length)} entries for ${String(ids.length)} intersections`,
        );
      }
      column.forEach((itemId, row) => {
        if (!itemIds.has(itemId)) {
          add(
            ['cubes', c, 'intersections', 'members', position, row],
            `cube ${cube.code}: ${itemId} is not a main item of dimension ${dimension.code}`,
          );
        }
      });
    });
  });
}

function checkMeasures(document: AttributeModelDocument, add: Add): void {
  const time = document.dimensions.find((dimension) => dimension.kind === 'time');
  const cubes = new Map(document.cubes.map((cube) => [cube.id, cube]));
  document.measures.forEach((measure, m) => {
    const cube = cubes.get(measure.cubeId);
    if (cube === undefined) {
      add(
        ['measures', m, 'cubeId'],
        `measure ${measure.code} belongs to a cube that does not exist`,
      );
      return;
    }
    const siblings = document.measures.filter((other) => other.cubeId === cube.id);
    for (const issue of validateMeasureAgainstCube(measure, {
      cube,
      timeDimensionId: time?.id ?? '',
      cubeMeasureIds: siblings.map((sibling) => sibling.id),
      cubeMeasures: siblings.filter((sibling) => sibling.id !== measure.id),
    })) {
      add(['measures', m, ...issue.path], `measure ${measure.code}: ${issue.message}`);
    }
  });
}

/** The attribute ids a dimension offers to a worksheet: its attributes and its main item. */
function rowAttributeIds(dimension: StandardAttributeDimension): Set<string> {
  return new Set([dimension.mainItem.attributeId, ...dimension.attributes.map((a) => a.id)]);
}

function checkWorksheets(document: AttributeModelDocument, add: Add): void {
  const standard = standardById(document);
  const cubeById = new Map(document.cubes.map((cube) => [cube.id, cube]));
  const measureById = new Map(document.measures.map((measure) => [measure.id, measure]));
  const time = document.dimensions.find(
    (dimension): dimension is TimeAttributeDimension => dimension.kind === 'time',
  );
  const periods = new Set(time?.members.ids ?? []);
  document.worksheets.forEach((worksheet, w) => {
    if (worksheet.rows.length > MAX_WORKSHEET_ROW_ATTRIBUTES) {
      add(
        ['worksheets', w, 'rows'],
        `worksheet ${worksheet.name} has more than ${String(MAX_WORKSHEET_ROW_ATTRIBUTES)} row attributes`,
      );
    }
    worksheet.rows.forEach((row, r) => {
      const dimension = standard.get(row.dimensionId);
      if (dimension === undefined) {
        add(
          ['worksheets', w, 'rows', r, 'dimensionId'],
          `worksheet ${worksheet.name}: dimension ${row.dimensionId} does not exist`,
        );
      } else if (!rowAttributeIds(dimension).has(row.attributeId)) {
        add(
          ['worksheets', w, 'rows', r, 'attributeId'],
          `worksheet ${worksheet.name}: ${row.attributeId} is not an attribute of dimension ${dimension.code}`,
        );
      }
    });
    const cubeIds = new Set<string>();
    worksheet.measureIds.forEach((measureId, i) => {
      const measure = measureById.get(measureId);
      if (measure === undefined) {
        add(
          ['worksheets', w, 'measureIds', i],
          `worksheet ${worksheet.name}: measure ${measureId} does not exist`,
        );
      } else {
        cubeIds.add(measure.cubeId);
      }
    });
    const rowDimensionIds = [...new Set(worksheet.rows.map((row) => row.dimensionId))];
    if (cubeIds.size > 0) {
      const covering = [...cubeIds].some((cubeId) => {
        const cube = cubeById.get(cubeId);
        return cube !== undefined && rowDimensionIds.every((id) => cube.dimensionIds.includes(id));
      });
      if (!covering) {
        add(
          ['worksheets', w, 'rows'],
          `worksheet ${worksheet.name}: no cube of its measures has every row dimension`,
        );
      }
      for (const dimensionId of rowDimensionIds) {
        if (
          ![...cubeIds].some((cubeId) => cubeById.get(cubeId)?.dimensionIds.includes(dimensionId))
        ) {
          add(
            ['worksheets', w, 'rows'],
            `worksheet ${worksheet.name}: dimension ${dimensionId} is in none of its cubes`,
          );
        }
      }
    }
    for (const [field, id] of [
      ['startPeriodId', worksheet.horizon.startPeriodId],
      ['endPeriodId', worksheet.horizon.endPeriodId],
    ] as const) {
      if (!periods.has(id)) {
        add(
          ['worksheets', w, 'horizon', field],
          `worksheet ${worksheet.name}: period ${id} does not exist`,
        );
      }
    }
  });
}

function checkScenarios(document: AttributeModelDocument, add: Add): void {
  if (document.scenarios.filter((scenario) => scenario.isDefault).length > 1) {
    add(['scenarios'], 'there can be only one default scenario');
  }
  document.scenarios.forEach((scenario, s) => {
    if (scenario.isDefault && scenario.status !== 'active') {
      add(['scenarios', s, 'status'], 'the default scenario must be active');
    }
  });
}

// --- Transition ---------------------------------------------------------------------------

/**
 * The rules that compare model N with N+1 (§4.3): the version follows on, no code changes, no
 * object changes dimension or attribute, and nothing a worksheet or a main item uses is deleted
 * (D16). Throws `ModelValidationError` for a broken sequence and `ModelConstraintError` listing
 * what blocks a delete.
 */
export function validateAttributeTransition(
  before: AttributeModelDocument,
  after: AttributeModelDocument,
): void {
  if (after.modelVersion !== before.modelVersion + 1) {
    throw new ModelValidationError(
      `model version ${String(after.modelVersion)} does not follow ${String(before.modelVersion)}`,
    );
  }
  const problems: string[] = [];
  const blocking: BlockingData[] = [];
  const afterDimensions = new Map(after.dimensions.map((dimension) => [dimension.id, dimension]));
  const afterWorksheets = new Map(after.worksheets.map((worksheet) => [worksheet.id, worksheet]));
  for (const dimension of before.dimensions) {
    const next = afterDimensions.get(dimension.id);
    if (next === undefined) {
      continue;
    }
    if (next.code !== dimension.code) {
      problems.push(`dimension ${dimension.code} cannot change its code`);
    }
    if (dimension.kind !== 'standard' || next.kind !== 'standard') {
      continue;
    }
    compareCodes(
      problems,
      `main item in dimension ${dimension.code}`,
      dimension.mainItems.ids,
      dimension.mainItems.codes,
      next.mainItems.ids,
      next.mainItems.codes,
    );
    const nextAttributes = new Map(next.attributes.map((attribute) => [attribute.id, attribute]));
    for (const attribute of dimension.attributes) {
      const kept = nextAttributes.get(attribute.id);
      if (kept === undefined) {
        for (const worksheet of before.worksheets) {
          if (
            afterWorksheets.has(worksheet.id) &&
            worksheet.rows.some((row) => row.attributeId === attribute.id)
          ) {
            blocking.push({
              kind: 'worksheet',
              id: worksheet.id,
              count: 1,
              description: `worksheet ${worksheet.name} groups its rows by attribute ${attribute.code}`,
            });
          }
        }
        continue;
      }
      if (kept.code !== attribute.code) {
        problems.push(`attribute ${attribute.code} cannot change its code`);
      }
      compareCodes(
        problems,
        `value in attribute ${attribute.code}`,
        attribute.values.ids,
        attribute.values.codes,
        kept.values.ids,
        kept.values.codes,
      );
      const keptValues = new Set(kept.values.ids);
      const column = dimension.mainItems.valueIndex[attribute.id];
      const used = new Set<string>();
      column?.forEach((position) => used.add(attribute.values.ids[position] as string));
      for (const valueId of attribute.values.ids) {
        if (!keptValues.has(valueId) && used.has(valueId)) {
          const at = attribute.values.ids.indexOf(valueId);
          blocking.push({
            kind: 'attribute_value',
            id: valueId,
            code: attribute.values.codes[at] as string,
            count: column?.filter((position) => position === at).length ?? 0,
            description: `value ${attribute.values.codes[at] as string} of attribute ${attribute.code} is used by main items`,
          });
        }
      }
    }
  }
  // A main item or value id never moves to another dimension or attribute.
  const owner = new Map<string, string>();
  for (const dimension of before.dimensions) {
    if (dimension.kind === 'standard') {
      dimension.mainItems.ids.forEach((id) => owner.set(`item:${id}`, dimension.id));
      for (const attribute of dimension.attributes) {
        attribute.values.ids.forEach((id) => owner.set(`value:${id}`, attribute.id));
        owner.set(`attribute:${attribute.id}`, dimension.id);
      }
    }
  }
  for (const dimension of after.dimensions) {
    if (dimension.kind !== 'standard') {
      continue;
    }
    for (const id of dimension.mainItems.ids) {
      const was = owner.get(`item:${id}`);
      if (was !== undefined && was !== dimension.id) {
        problems.push(`main item ${id} cannot move to another dimension`);
      }
    }
    for (const attribute of dimension.attributes) {
      const wasDimension = owner.get(`attribute:${attribute.id}`);
      if (wasDimension !== undefined && wasDimension !== dimension.id) {
        problems.push(`attribute ${attribute.code} cannot move to another dimension`);
      }
      for (const id of attribute.values.ids) {
        const was = owner.get(`value:${id}`);
        if (was !== undefined && was !== attribute.id) {
          problems.push(`value ${id} cannot move to another attribute`);
        }
      }
    }
  }
  if (
    after.time.horizonStartYear > before.time.horizonStartYear ||
    after.time.horizonEndYear < before.time.horizonEndYear
  ) {
    problems.push('the horizon can only grow');
  }
  if (problems.length > 0) {
    const first = problems[0] as string;
    const more = problems.length > 1 ? ` (and ${String(problems.length - 1)} more)` : '';
    throw new ModelValidationError(`${first}${more}`, {
      issues: problems.map((message) => ({ path: [], message })),
    });
  }
  if (blocking.length > 0) {
    const first = blocking[0] as BlockingData;
    const more = blocking.length > 1 ? ` (and ${String(blocking.length - 1)} more)` : '';
    throw new ModelConstraintError(`${first.description}${more}`, blocking);
  }
}

function compareCodes(
  problems: string[],
  what: string,
  beforeIds: readonly string[],
  beforeCodes: readonly string[],
  afterIds: readonly string[],
  afterCodes: readonly string[],
): void {
  const next = new Map(afterIds.map((id, at) => [id, afterCodes[at] as string]));
  beforeIds.forEach((id, at) => {
    const code = next.get(id);
    if (code !== undefined && code !== beforeCodes[at]) {
      problems.push(`${what} ${beforeCodes[at] as string} cannot change its code`);
    }
  });
}
