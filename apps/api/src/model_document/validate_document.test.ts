import { describe, expect, it } from 'vitest';
import { DuplicateError, ModelValidationError } from '../model/errors';
import type { ModelDocument } from './document';
import { buildDemoDocument, clone, dimensionByCode } from './test_support';
import { validateDocument } from './validate_document';

const base = buildDemoDocument();

function catchError(document: ModelDocument): unknown {
  try {
    validateDocument(document);
  } catch (error) {
    return error;
  }
  return undefined;
}

/** Breaks a copy of the demo document and expects a 422 whose first issue is at `path`. */
function expectInvalid(
  name: string,
  mutate: (doc: ModelDocument) => void,
  path: (string | number)[],
  message: string | RegExp,
): void {
  it(name, () => {
    const doc = clone(base);
    mutate(doc);
    const error = catchError(doc);
    expect(error).toBeInstanceOf(ModelValidationError);
    const failure = error as ModelValidationError;
    expect(failure.statusCode).toBe(422);
    expect(failure.code).toBe('model_invalid');
    const { issues } = failure.details as {
      issues: { path: (string | number)[]; message: string }[];
    };
    const match = issues.find((issue) => JSON.stringify(issue.path) === JSON.stringify(path));
    expect(match, JSON.stringify(issues)).toBeDefined();
    expect(match?.message).toMatch(message);
  });
}

function expectDuplicate(
  name: string,
  mutate: (doc: ModelDocument) => void,
  message: string | RegExp,
): void {
  it(name, () => {
    const doc = clone(base);
    mutate(doc);
    const error = catchError(doc);
    expect(error).toBeInstanceOf(DuplicateError);
    expect((error as DuplicateError).statusCode).toBe(409);
    expect((error as DuplicateError).code).toBe('duplicate');
    expect((error as DuplicateError).message).toMatch(message);
  });
}

describe('a valid document', () => {
  it('passes and returns the indexed model', () => {
    const model = validateDocument(clone(base));
    expect(model.dimensions).toHaveLength(3);
    expect(model.intersectionCube.size).toBe(base.cubes[0]?.intersections.ids.length);
  });

  it('accepts a model with no dimensions at all', () => {
    const empty = clone(base);
    empty.dimensions = [];
    empty.cubes = [];
    empty.measures = [];
    empty.worksheets = [];
    expect(() => validateDocument(empty)).not.toThrow();
  });
});

describe('shape (CHECK constraints)', () => {
  expectInvalid(
    'rejects an empty dimension name',
    (d) => {
      d.dimensions[0]!.name = '';
    },
    ['dimensions', 0, 'name'],
    /must not be empty/,
  );
  expectInvalid(
    'rejects an unknown dimension kind',
    (d) => {
      (d.dimensions[0] as { kind: string }).kind = 'other';
    },
    ['dimensions', 0, 'kind'],
    /./,
  );
  expectInvalid(
    'rejects an empty member code',
    (d) => {
      d.dimensions[0]!.members.codes[1] = '';
    },
    ['dimensions', 0, 'members', 'codes', 1],
    /must not be empty/,
  );
  expectInvalid(
    'rejects an unknown spread fallback',
    (d) => {
      (d.measures[0] as { spreadFallback: string }).spreadFallback = 'x';
    },
    ['measures', 0, 'spreadFallback'],
    /./,
  );
  expectInvalid(
    'rejects a weighted average without a weight',
    (d) => {
      d.measures[2]!.aggregation = { default: 'weightedAverage' };
    },
    ['measures', 2, 'aggregation', 'weightMeasureId'],
    /weightMeasureId is required/,
  );
  expectInvalid(
    'rejects an unknown scenario status',
    (d) => {
      (d.scenarios[0] as { status: string }).status = 'gone';
    },
    ['scenarios', 0, 'status'],
    /./,
  );
  expectInvalid(
    'rejects an unknown calendar type',
    (d) => {
      (d.time as { type: string }).type = 'lunar';
    },
    ['time', 'type'],
    /./,
  );
  expectInvalid(
    'rejects a week start other than Monday or Sunday',
    (d) => {
      (d.time as { weekStartDay: number }).weekStartDay = 3;
    },
    ['time', 'weekStartDay'],
    /./,
  );
  expectInvalid(
    'rejects a horizon outside 1900–2200',
    (d) => {
      d.time.horizonStartYear = 1800;
    },
    ['time', 'horizonStartYear'],
    /./,
  );
  expectInvalid(
    'rejects fiscal fields on a Gregorian calendar',
    (d) => {
      d.time.fiscalYearStart = { month: 1, weekday: 1 };
    },
    ['time', 'fiscalYearStart'],
    /only allowed for fiscal/,
  );
  expectInvalid(
    'requires fiscal fields on a fiscal calendar',
    (d) => {
      d.time.type = 'fiscal_445';
    },
    ['time', 'fiscalYearStart'],
    /required for fiscal/,
  );
  expectInvalid(
    'rejects an attribute that is not an object of columns',
    (d) => {
      (d.dimensions[0]!.members as { attributes: unknown }).attributes = [];
    },
    ['dimensions', 0, 'members', 'attributes'],
    /./,
  );
  expectInvalid(
    'rejects a measure whose aggregation is not an object',
    (d) => {
      (d.measures[0] as { aggregation: unknown }).aggregation = 'sum';
    },
    ['measures', 0, 'aggregation'],
    /./,
  );
  expectInvalid(
    'rejects a status that is neither open nor closed',
    (d) => {
      (dimensionByCode(d, 'TIME').members.statuses as unknown[])[2] = 'pending';
    },
    ['dimensions', 2, 'members', 'statuses', 2],
    /./,
  );
  expectInvalid(
    'rejects a counter that is not positive',
    (d) => {
      d.nextId.member = 0;
    },
    ['nextId', 'member'],
    /./,
  );
  expectInvalid(
    'rejects a short column',
    (d) => {
      d.dimensions[0]!.members.names.pop();
    },
    ['dimensions', 0, 'members', 'names'],
    /column names has/,
  );
  expectInvalid(
    'rejects a short attribute column',
    (d) => {
      d.dimensions[0]!.members.attributes['group']!.pop();
    },
    ['dimensions', 0, 'members', 'attributes.group'],
    /column attributes.group/,
  );
  expectInvalid(
    'rejects dates on a standard dimension',
    (d) => {
      d.dimensions[0]!.members.statuses = [];
    },
    ['dimensions', 0, 'members', 'statuses'],
    /only for time members/,
  );
  expectInvalid(
    'rejects a time dimension without date columns',
    (d) => {
      delete dimensionByCode(d, 'TIME').members.startDates;
    },
    ['dimensions', 2, 'members', 'startDates'],
    /column startDates/,
  );
  expectInvalid(
    'rejects an intersection tuple of the wrong width',
    (d) => {
      d.cubes[0]!.intersections.members.pop();
    },
    ['cubes', 0, 'intersections', 'members'],
    /needs 2 members/,
  );
  expectInvalid(
    'rejects a short intersection column',
    (d) => {
      d.cubes[0]!.intersections.members[1]!.pop();
    },
    ['cubes', 0, 'intersections', 'members', 1],
    /has 47 entries for 48/,
  );
  expectInvalid(
    'rejects a cube with no dimensions',
    (d) => {
      d.cubes[0]!.dimensionIds = [];
    },
    ['cubes', 0, 'dimensionIds'],
    /at least one/,
  );
  expectInvalid(
    'rejects level depth above 9',
    (d) => {
      d.dimensions[0]!.levels[2]!.depth = 10;
    },
    ['dimensions', 0, 'levels', 2, 'depth'],
    /above the maximum 9/,
  );
  expectInvalid(
    'rejects a standard dimension with no levels',
    (d) => {
      d.dimensions[1]!.levels = [];
    },
    ['dimensions', 1, 'levels'],
    /between 1 and 10 levels/,
  );
  expectInvalid(
    'rejects a standard dimension with more than 10 levels',
    (d) => {
      const dimension = d.dimensions[1]!;
      dimension.levels = Array.from({ length: 11 }, (_, i) => ({
        id: `9${String(i)}`,
        name: `L${String(i)}`,
        depth: i,
      }));
    },
    ['dimensions', 1, 'levels'],
    /between 1 and 10 levels/,
  );
  expectInvalid(
    'rejects a time dimension that does not have four levels',
    (d) => {
      dimensionByCode(d, 'TIME').levels.pop();
    },
    ['dimensions', 2, 'levels'],
    /exactly 4 levels/,
  );
  expectInvalid(
    'rejects level depths that do not increase',
    (d) => {
      const levels = d.dimensions[0]!.levels;
      levels[1]!.depth = 5;
      levels[2]!.depth = 3;
    },
    ['dimensions', 0, 'levels', 2, 'depth'],
    /strictly increasing/,
  );
});

describe('uniqueness (UNIQUE constraints)', () => {
  expectDuplicate(
    'dimension codes',
    (d) => {
      d.dimensions[1]!.code = d.dimensions[0]!.code;
    },
    /dimension code "PRODUCT"/,
  );
  expectDuplicate(
    'member codes within a dimension',
    (d) => {
      const m = d.dimensions[0]!.members;
      m.codes[2] = m.codes[1] as string;
    },
    /member code in dimension PRODUCT/,
  );
  expectDuplicate(
    'level names within a dimension',
    (d) => {
      const l = d.dimensions[0]!.levels;
      l[1]!.name = l[0]!.name;
    },
    /level name in dimension PRODUCT/,
  );
  expectDuplicate(
    'level depths within a dimension',
    (d) => {
      const l = d.dimensions[0]!.levels;
      l[1]!.depth = l[0]!.depth;
    },
    /level depth in dimension PRODUCT/,
  );
  expectDuplicate(
    'cube codes',
    (d) => {
      const second = clone(d.cubes[0]!);
      second.id = '90';
      second.name = 'Other';
      d.cubes.push(second);
    },
    /cube code "DEMAND"/,
  );
  expectDuplicate(
    'cube names',
    (d) => {
      const second = clone(d.cubes[0]!);
      second.id = '90';
      second.code = 'OTHER';
      d.cubes.push(second);
    },
    /cube name "Demand"/,
  );
  expectDuplicate(
    'measure codes',
    (d) => {
      d.measures[1]!.code = d.measures[0]!.code;
    },
    /measure code "UNITS"/,
  );
  expectDuplicate(
    'scenario codes',
    (d) => {
      d.scenarios.push({ ...d.scenarios[0]!, id: '90', name: 'Other', isDefault: false });
    },
    /scenario code "BASE"/,
  );
  expectDuplicate(
    'scenario names',
    (d) => {
      d.scenarios.push({ ...d.scenarios[0]!, id: '90', code: 'OTHER', isDefault: false });
    },
    /scenario name "Baseline"/,
  );
  expectDuplicate(
    'worksheet names',
    (d) => {
      d.worksheets.push({ ...d.worksheets[0]!, id: '90' });
    },
    /worksheet name "Demand plan"/,
  );
  expectDuplicate(
    'one intersection per member tuple',
    (d) => {
      const { ids, members } = d.cubes[0]!.intersections;
      ids.push('9000');
      members[0]!.push(members[0]![0] as string);
      members[1]!.push(members[1]![0] as string);
    },
    /intersection ".*" is already in cube DEMAND/,
  );
});

describe('references and structure (foreign keys and triggers)', () => {
  expectInvalid(
    'allows only one time dimension',
    (d) => {
      const second = clone(dimensionByCode(d, 'TIME'));
      second.id = '90';
      second.code = 'TIME2';
      second.levels.forEach((level, i) => {
        level.id = String(900 + i);
      });
      second.members.levelIds = second.members.levelIds.map((id) =>
        id === null ? null : `9${id.padStart(2, '0')}`,
      );
      second.members.ids = second.members.ids.map((id) => String(5000 + Number(id)));
      second.members.parentIds = second.members.parentIds.map((id) =>
        id === null ? null : String(5000 + Number(id)),
      );
      d.dimensions.push(second);
      d.nextId.dimension = 91;
      d.nextId.level = 1000;
      d.nextId.member = 10000;
    },
    ['dimensions'],
    /only one time dimension/,
  );

  expectInvalid(
    'needs a root in every dimension',
    (d) => {
      const m = d.dimensions[1]!.members;
      for (const column of [
        m.ids,
        m.codes,
        m.names,
        m.parentIds,
        m.levelIds,
        m.sortOrders,
        m.attributes['group']!,
      ]) {
        column.splice(0);
      }
      d.cubes[0]!.intersections = { ids: [], members: [[], []] };
    },
    ['dimensions', 1, 'members'],
    /exactly one root member, found 0/,
  );

  expectInvalid(
    'allows one root only',
    (d) => {
      const m = d.dimensions[0]!.members;
      m.parentIds[1] = null;
      m.codes[1] = 'ALL2';
    },
    ['dimensions', 0, 'members'],
    /exactly one root member, found 2/,
  );

  expectInvalid(
    'lets only ALL be a root',
    (d) => {
      const m = d.dimensions[0]!.members;
      m.parentIds[1] = null;
      m.levelIds[1] = null;
    },
    ['dimensions', 0, 'members', 'parentIds', 1],
    /has no parent: only the system root "ALL"/,
  );

  expectInvalid(
    'reserves the code ALL for the root',
    (d) => {
      const m = d.dimensions[0]!.members;
      m.codes[0] = 'ROOT';
      m.codes[1] = 'ALL';
    },
    ['dimensions', 0, 'members', 'codes', 1],
    /reserved for the system root/,
  );

  expectInvalid(
    'gives the root no level',
    (d) => {
      const m = d.dimensions[0]!.members;
      m.levelIds[0] = d.dimensions[0]!.levels[0]!.id;
    },
    ['dimensions', 0, 'members', 'levelIds', 0],
    /has no level/,
  );

  expectInvalid(
    'needs dates and status on time members',
    (d) => {
      dimensionByCode(d, 'TIME').members.statuses![3] = null;
    },
    ['dimensions', 2, 'members', 'startDates', 3],
    /needs start_date, end_date and status/,
  );

  expectInvalid(
    'keeps dates off the time root',
    (d) => {
      dimensionByCode(d, 'TIME').members.statuses![0] = 'open';
    },
    ['dimensions', 2, 'members', 'startDates', 0],
    /only for time members/,
  );

  expectInvalid(
    'orders a time member start before its end',
    (d) => {
      const m = dimensionByCode(d, 'TIME').members;
      m.endDates![1] = '2000-01-01';
    },
    ['dimensions', 2, 'members', 'endDates', 1],
    /ends before it starts/,
  );

  expectInvalid(
    'keeps a parent in the member’s own dimension',
    (d) => {
      d.dimensions[0]!.members.parentIds[2] = d.dimensions[1]!.members.ids[1] as string;
    },
    ['dimensions', 0, 'members', 'parentIds', 2],
    /is not a member of dimension PRODUCT/,
  );

  expectInvalid(
    'keeps a level in the member’s own dimension',
    (d) => {
      d.dimensions[0]!.members.levelIds[1] = d.dimensions[1]!.levels[0]!.id;
    },
    ['dimensions', 0, 'members', 'levelIds', 1],
    /is not a level of dimension PRODUCT/,
  );

  expectInvalid(
    'puts a child exactly one level below its parent',
    (d) => {
      const m = d.dimensions[0]!.members;
      m.levelIds[2] = d.dimensions[0]!.levels[0]!.id; // a family at the category level
    },
    ['dimensions', 0, 'members', 'levelIds', 2],
    /is at level depth 0 but its parent is at depth 0/,
  );

  expectInvalid(
    'rejects a cycle, which depth cannot allow',
    (d) => {
      const m = d.dimensions[0]!.members;
      const category = 1;
      m.parentIds[category] = m.ids[3] as string; // a category under its own grandchild
    },
    ['dimensions', 0, 'members', 'levelIds', 1],
    /is at level depth 0 but its parent is at depth 1/,
  );

  expectInvalid(
    'keeps time out of a cube',
    (d) => {
      d.cubes[0]!.dimensionIds[1] = dimensionByCode(d, 'TIME').id;
    },
    ['cubes', 0, 'dimensionIds', 1],
    /time is implicit/,
  );

  expectInvalid(
    'needs the cube dimensions to exist',
    (d) => {
      d.cubes[0]!.dimensionIds[1] = '999';
    },
    ['cubes', 0, 'dimensionIds', 1],
    /does not exist/,
  );

  expectInvalid(
    'lists a cube dimension once',
    (d) => {
      d.cubes[0]!.dimensionIds[1] = d.cubes[0]!.dimensionIds[0] as string;
    },
    ['cubes', 0, 'dimensionIds', 1],
    /listed more than once/,
  );

  expectInvalid(
    'puts only leaf members in an intersection',
    (d) => {
      d.cubes[0]!.intersections.members[0]![0] = d.dimensions[0]!.members.ids[1] as string;
    },
    ['cubes', 0, 'intersections', 'members', 0, 0],
    /not a leaf member of the cube dimension/,
  );

  expectInvalid(
    'puts the right dimension at each tuple position',
    (d) => {
      d.cubes[0]!.intersections.members[1]![0] = d.cubes[0]!.intersections.members[0]![0] as string;
    },
    ['cubes', 0, 'intersections', 'members', 1, 0],
    /not a leaf member of the cube dimension/,
  );

  expectInvalid(
    'needs a measure’s cube to exist',
    (d) => {
      d.measures[0]!.cubeId = '999';
    },
    ['measures', 0, 'cubeId'],
    /cube that does not exist/,
  );

  expectInvalid(
    'keeps a weight measure inside the cube',
    (d) => {
      d.measures[2]!.aggregation = { default: 'weightedAverage', weightMeasureId: '999' };
    },
    ['measures', 2, 'aggregation', 'weightMeasureId'],
    /is not in cube/,
  );

  expectInvalid(
    'refuses a cycle of weight measures',
    (d) => {
      d.measures[0]!.aggregation = {
        default: 'weightedAverage',
        weightMeasureId: d.measures[2]!.id,
      };
      d.measures[1]!.aggregation = d.measures[0]!.aggregation;
    },
    ['measures', 2, 'aggregation', 'weightMeasureId'],
    /cycle/,
  );

  expectInvalid(
    'needs an override baseline to be read-only',
    (d) => {
      d.measures[0]!.editable = true;
    },
    ['measures', 1, 'override', 'baselineMeasureId'],
    /must be read-only/,
  );

  expectInvalid(
    'needs an aggregation override to name a cube dimension',
    (d) => {
      d.measures[0]!.aggregation = {
        default: 'sum',
        overrides: [{ dimensionId: '999', rule: 'max' }],
      };
      d.measures[1]!.aggregation = d.measures[0]!.aggregation;
    },
    ['measures', 0, 'aggregation', 'overrides', 0, 'dimensionId'],
    /not a dimension of cube/,
  );

  expectInvalid(
    'needs editable levels to belong to the dimension',
    (d) => {
      d.measures[1]!.editableLevels = { [d.dimensions[0]!.id]: [d.dimensions[1]!.levels[0]!.id] };
    },
    ['measures', 1, 'editableLevels', '1'],
    /is not a level of dimension PRODUCT/,
  );

  expectInvalid(
    'needs worksheet dimensions to exist',
    (d) => {
      d.worksheets[0]!.slicerDimensionIds = ['999'];
    },
    ['worksheets', 0, 'slicerDimensionIds', 0],
    /refers to a dimension that does not exist/,
  );

  expectInvalid(
    'needs worksheet measures to exist',
    (d) => {
      d.worksheets[0]!.measureIds = ['999'];
    },
    ['worksheets', 0, 'measureIds', 0],
    /refers to a measure that does not exist/,
  );

  expectInvalid(
    'needs worksheet horizon periods to be time members',
    (d) => {
      d.worksheets[0]!.horizon.startPeriodId = d.dimensions[0]!.members.ids[1] as string;
    },
    ['worksheets', 0, 'horizon', 'startPeriodId'],
    /must use periods of the time dimension/,
  );

  expectInvalid(
    'keeps rows and slicers disjoint',
    (d) => {
      d.worksheets[0]!.slicerDimensionIds = [d.worksheets[0]!.rowDimensionIds[0] as string];
    },
    ['worksheets', 0, 'slicerDimensionIds', 0],
    /both a row dimension and a slicer/,
  );

  expectInvalid(
    'allows one default scenario',
    (d) => {
      d.scenarios.push({ id: '90', code: 'B', name: 'B', isDefault: true, status: 'active' });
      d.nextId.scenario = 91;
    },
    ['scenarios'],
    /only one default scenario/,
  );

  expectInvalid(
    'keeps the default scenario active',
    (d) => {
      d.scenarios[0]!.status = 'archived';
    },
    ['scenarios', 0, 'status'],
    /must be active/,
  );

  it('reports every structural issue together, with the first one as the message', () => {
    const doc = clone(base);
    doc.scenarios[0]!.status = 'archived';
    doc.worksheets[0]!.measureIds = ['999'];
    const error = catchError(doc) as ModelValidationError;
    const { issues } = error.details as { issues: unknown[] };
    expect(issues).toHaveLength(2);
    expect(error.message).toMatch(/\(and 1 more\)$/);
  });
});

describe('ids (never reused)', () => {
  expectInvalid(
    'rejects an id at or above its counter',
    (d) => {
      d.nextId.member = 5;
    },
    ['dimensions', 0, 'members', 'ids', 5],
    /is not below the next member id 5/,
  );

  expectInvalid(
    'rejects an id twice in one kind',
    (d) => {
      d.dimensions[0]!.members.ids[2] = d.dimensions[0]!.members.ids[1] as string;
    },
    ['dimensions', 0, 'members', 'ids', 2],
    /is used twice/,
  );

  expectInvalid(
    'rejects a member id shared by two dimensions',
    (d) => {
      d.dimensions[1]!.members.ids[1] = d.dimensions[0]!.members.ids[1] as string;
    },
    ['dimensions', 1, 'members', 'ids', 1],
    /member id ".*" is used twice/,
  );

  expectInvalid(
    'rejects an id that is not a number the counter issues',
    (d) => {
      d.measures[0]!.id = 'abc';
    },
    ['measures', 0, 'id'],
    /is not below the next measure id/,
  );

  it('keeps different kinds on separate counters, as today’s tables do', () => {
    // Dimension 1, member 1, level 1, cube 1 and measure 1 all exist in the demo model.
    expect(base.dimensions[0]?.id).toBe('1');
    expect(base.cubes[0]?.id).toBe('1');
    expect(base.measures[0]?.id).toBe('1');
    expect(() => validateDocument(clone(base))).not.toThrow();
  });
});
