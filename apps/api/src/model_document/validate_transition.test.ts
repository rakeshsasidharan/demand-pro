import { describe, expect, it } from 'vitest';
import { ValueCounts } from '../event_log/value_counts';
import { ModelConstraintError, ModelValidationError } from '../model/errors';
import type { ModelDocument } from './document';
import { allocateIds } from './document';
import { indexModel } from './loaded_model';
import { buildDemoDocument, clone, dimensionByCode } from './test_support';
import { transitionNeedsCounts, validateTransition } from './validate_transition';

const base = buildDemoDocument({ products: 12, locations: 4 });
const noValues = ValueCounts.from([]);

/** The document that follows `base` after `mutate`, version bumped. */
function next(mutate: (doc: ModelDocument) => void, from: ModelDocument = base): ModelDocument {
  const doc = clone(from);
  doc.modelVersion = from.modelVersion + 1;
  mutate(doc);
  return doc;
}

function run(
  after: ModelDocument,
  counts: ValueCounts = noValues,
  before: ModelDocument = base,
): unknown {
  try {
    validateTransition(indexModel(before), indexModel(after), counts);
  } catch (error) {
    return error;
  }
  return undefined;
}

function blockedBy(
  error: unknown,
): { kind: string; id?: string; code?: string; count: number; description: string }[] {
  expect(error).toBeInstanceOf(ModelConstraintError);
  const failure = error as ModelConstraintError;
  expect(failure.statusCode).toBe(409);
  expect(failure.code).toBe('model_constraint');
  expect(failure.details).toEqual({ blocking: failure.blocking });
  return [...failure.blocking];
}

describe('sequence and ids', () => {
  it('accepts a model that only gains a worksheet', () => {
    const after = next((d) => {
      const { ids, document } = allocateIds(d, 'worksheet', 1);
      Object.assign(d, document);
      d.worksheets.push({ ...d.worksheets[0]!, id: ids[0] as string, name: 'Second' });
    });
    expect(run(after)).toBeUndefined();
  });

  it('refuses a version that does not follow', () => {
    const error = run(
      next((d) => {
        d.modelVersion = 5;
      }),
    );
    expect(error).toBeInstanceOf(ModelValidationError);
    expect((error as ModelValidationError).message).toMatch(/does not follow/);
  });

  it('refuses a counter that goes back', () => {
    const error = run(
      next((d) => {
        d.nextId.measure -= 1;
      }),
    );
    expect(error).toBeInstanceOf(ModelValidationError);
    expect((error as ModelValidationError).message).toMatch(/next measure id went back/);
  });

  it('refuses to reuse an id that was issued and later deleted', () => {
    // The scenario had id 1; a change deletes it, then a new one takes the old id.
    const deleted = next((d) => {
      d.scenarios = [];
    });
    const reused = next((d) => {
      d.scenarios = [{ id: '1', code: 'NEW', name: 'New', isDefault: false, status: 'active' }];
    }, deleted);
    const error = run(reused, noValues, deleted);
    expect(error).toBeInstanceOf(ModelValidationError);
    expect((error as ModelValidationError).message).toMatch(/scenario id 1 was issued before/);
  });

  it('allows a new id taken from the counter', () => {
    const after = next((d) => {
      const { ids, document } = allocateIds(d, 'scenario', 1);
      Object.assign(d, document);
      d.scenarios.push({
        id: ids[0] as string,
        code: 'UP',
        name: 'Upside',
        isDefault: false,
        status: 'active',
      });
    });
    expect(run(after)).toBeUndefined();
    expect(after.scenarios[1]?.id).toBe(String(base.nextId.scenario));
    expect(after.nextId.scenario).toBe(base.nextId.scenario + 1);
  });
});

describe('structural rules (the triggers that used OLD and NEW)', () => {
  it('never changes the kind of a dimension', () => {
    const after = next((d) => {
      d.dimensions[0]!.kind = 'time';
    });
    const [issue] = blockedBy(run(after));
    expect(issue).toMatchObject({ kind: 'dimension', id: '1', code: 'PRODUCT', count: 1 });
  });

  it('never moves a member to another dimension', () => {
    const after = next((d) => {
      const from = d.dimensions[0]!.members;
      const to = d.dimensions[1]!.members;
      const row = from.ids.length - 1;
      const moved = from.ids[row] as string;
      for (const key of ['ids', 'codes', 'names', 'parentIds', 'levelIds', 'sortOrders'] as const) {
        (to[key] as unknown[]).push(from[key][row]);
        from[key].pop();
      }
      for (const column of Object.values(from.attributes)) column.pop();
      for (const column of Object.values(to.attributes)) column.push(null);
      expect(moved).toBeDefined();
    });
    const issues = blockedBy(run(after));
    expect(issues[0]?.kind).toBe('member');
    expect(issues[0]?.description).toMatch(/cannot move to another dimension/);
  });

  it('keeps the level of a member that has children', () => {
    const after = next((d) => {
      const m = d.dimensions[0]!.members;
      m.levelIds[1] = d.dimensions[0]!.levels[1]!.id; // a category, which has families
    });
    const [issue] = blockedBy(run(after));
    expect(issue).toMatchObject({ kind: 'children', code: 'PRODUCT-0-0' });
    expect(issue?.count).toBeGreaterThan(0);
  });

  it('lets a childless member change level', () => {
    const after = next((d) => {
      const m = d.dimensions[0]!.members;
      m.levelIds[m.ids.length - 1] = d.dimensions[0]!.levels[1]!.id;
    });
    expect(run(after)).toBeUndefined();
  });

  it('keeps the depth of a level that has members', () => {
    const after = next((d) => {
      const levels = d.dimensions[0]!.levels;
      [levels[0]!.depth, levels[1]!.depth] = [levels[1]!.depth, levels[0]!.depth];
    });
    const [issue] = blockedBy(run(after));
    const categories = base.dimensions[0]!.members.levelIds.filter(
      (id) => id === base.dimensions[0]!.levels[0]!.id,
    ).length;
    expect(issue).toEqual({
      kind: 'members',
      id: base.dimensions[0]!.levels[0]!.id,
      code: 'Category',
      count: categories,
      description: `level Category has ${String(categories)} members`,
    });
  });

  it('lets a level without members change depth', () => {
    const empty = next((d) => {
      d.dimensions[1]!.levels.push({ id: '90', name: 'Bin', depth: 2 });
      d.nextId.level = 91;
    });
    const after = next((d) => {
      d.dimensions[1]!.levels[2]!.depth = 3;
    }, empty);
    expect(run(after, noValues, empty)).toBeUndefined();
  });

  it('fixes the dimensions of a cube that has intersections', () => {
    const after = next((d) => {
      d.cubes[0]!.dimensionIds.reverse();
    });
    const [issue] = blockedBy(run(after));
    expect(issue).toMatchObject({ kind: 'intersections', code: 'DEMAND', count: 48 });
  });

  it('lets a cube without intersections change its dimensions', () => {
    const bare = buildDemoDocument({ intersections: false });
    const after = next((d) => {
      d.cubes[0]!.dimensionIds.reverse();
      d.cubes[0]!.intersections.members.reverse();
    }, bare);
    expect(run(after, noValues, bare)).toBeUndefined();
  });

  it('lets the horizon only grow', () => {
    const grown = next((d) => {
      d.time.horizonEndYear += 1;
      d.time.horizonStartYear -= 1;
    });
    expect(run(grown)).toBeUndefined();
    const shorter = next((d) => {
      d.time.horizonEndYear -= 1;
    });
    expect(blockedBy(run(shorter))[0]?.kind).toBe('time_horizon');
    const later = next((d) => {
      d.time.horizonStartYear += 1;
    });
    expect(blockedBy(run(later))[0]?.kind).toBe('time_horizon');
  });

  it('lets the closed-through date change at any time', () => {
    expect(
      run(
        next((d) => {
          d.time.closedThrough = '2026-03-01';
        }),
      ),
    ).toBeUndefined();
  });

  it('changes the calendar structure only when no worksheet has a horizon', () => {
    const after = next((d) => {
      d.time.weekStartDay = 7;
    });
    const [issue] = blockedBy(run(after));
    expect(issue).toMatchObject({ kind: 'worksheets', count: 1 });

    const without = next((d) => {
      d.worksheets = [];
    });
    const changed = next((d) => {
      d.time.weekStartDay = 7;
    }, without);
    expect(run(changed, noValues, without)).toBeUndefined();
  });

  it('collects every blocking reason, not just the first', () => {
    const after = next((d) => {
      d.dimensions[0]!.kind = 'time';
      d.time.horizonEndYear -= 1;
    });
    expect(blockedBy(run(after)).map((b) => b.kind)).toEqual(['dimension', 'time_horizon']);
  });
});

describe('value guards (design §14.3)', () => {
  const unitsId = base.measures[0]!.id;
  const forecastId = base.measures[1]!.id;
  const firstIntersection = base.cubes[0]!.intersections.ids[0] as string;
  const withValues = ValueCounts.from([
    [unitsId, firstIntersection, 30],
    [forecastId, firstIntersection, 5],
  ]);

  it('blocks deleting a measure that holds values, naming it and its count', () => {
    const after = next((d) => {
      d.measures = d.measures.filter((m) => m.code !== 'PRICE' && m.code !== 'FORECAST');
      d.measures[0]!.aggregation = { default: 'sum' };
    });
    const error = run(after, withValues);
    expect(blockedBy(error)).toEqual([
      {
        kind: 'measure_values',
        id: forecastId,
        code: 'FORECAST',
        count: 5,
        description: 'measure FORECAST has values',
      },
    ]);
  });

  it('lets a measure without values go', () => {
    const after = next((d) => {
      d.measures = d.measures.filter((m) => m.code !== 'PRICE');
    });
    expect(run(after, withValues)).toBeUndefined();
    expect(run(after)).toBeUndefined();
  });

  it('blocks moving a measure to another cube while it holds values', () => {
    const second = next((d) => {
      const other = clone(d.cubes[0]!);
      other.id = '90';
      other.code = 'OTHER';
      other.name = 'Other';
      d.cubes.push(other);
      d.nextId.cube = 91;
    });
    const after = next((d) => {
      d.measures[0]!.cubeId = '90';
    }, second);
    expect(blockedBy(run(after, withValues, second))[0]).toMatchObject({
      kind: 'measure_values',
      code: 'UNITS',
      count: 30,
    });
    expect(run(after, noValues, second)).toBeUndefined();
  });

  it('blocks changing cube dimensions when the cube’s measures hold values', () => {
    const bare = buildDemoDocument({ intersections: false });
    const after = next((d) => {
      d.cubes[0]!.dimensionIds.reverse();
    }, bare);
    const stale = ValueCounts.from([[bare.measures[0]!.id, 'gone', 4]]);
    const [issue] = blockedBy(run(after, stale, bare));
    expect(issue).toMatchObject({ kind: 'measure_values', code: 'UNITS', count: 4 });
    expect(issue?.description).toMatch(/of cube DEMAND has values/);
  });

  it('blocks a calendar structure change while any value exists', () => {
    const noSheets = next((d) => {
      d.worksheets = [];
    });
    const after = next((d) => {
      d.time.type = 'fiscal_445';
      d.time.fiscalYearStart = { month: 2, weekday: 1 };
    }, noSheets);
    const [issue] = blockedBy(run(after, withValues, noSheets));
    expect(issue).toMatchObject({ kind: 'values', count: 35 });
    expect(run(after, noValues, noSheets)).toBeUndefined();
  });

  it('blocks deleting a member whose intersections hold values, and lets a value-less one go', () => {
    const product = dimensionByCode(base, 'PRODUCT');
    const lastProduct = product.members.ids[product.members.ids.length - 1] as string;
    const after = next((d) => {
      const cube = d.cubes[0]!;
      const keep = cube.intersections.members[0]!.map((id) => id !== lastProduct);
      cube.intersections.ids = cube.intersections.ids.filter((_, i) => keep[i]);
      cube.intersections.members = cube.intersections.members.map((col) =>
        col.filter((_, i) => keep[i]),
      );
      const m = d.dimensions[0]!.members;
      const row = m.ids.indexOf(lastProduct);
      for (const key of ['ids', 'codes', 'names', 'parentIds', 'levelIds', 'sortOrders'] as const) {
        m[key].splice(row, 1);
      }
      m.attributes['group']!.splice(row, 1);
    });
    const removedIds = base.cubes[0]!.intersections.ids.filter(
      (_, i) => base.cubes[0]!.intersections.members[0]![i] === lastProduct,
    );
    expect(removedIds.length).toBe(4);
    const valued = ValueCounts.from([[unitsId, removedIds[1] as string, 7]]);
    const [issue] = blockedBy(run(after, valued));
    expect(issue).toMatchObject({ kind: 'measure_values', code: 'UNITS', count: 7 });
    expect(issue?.description).toMatch(/removed intersections/);
    expect(run(after, withValues)).toBeUndefined();
  });

  it('counts only the changes that need the index', () => {
    const rename = next((d) => {
      d.measures[0]!.name = 'Units sold';
    });
    const move = next((d) => {
      d.measures = d.measures.filter((m) => m.code !== 'PRICE');
    });
    const calendar = next((d) => {
      d.time.weekStartDay = 7;
    });
    const cube = next((d) => {
      d.cubes[0]!.dimensionIds.reverse();
    });
    const horizon = next((d) => {
      d.time.horizonEndYear += 1;
    });
    const need = (after: ModelDocument): boolean =>
      transitionNeedsCounts(indexModel(base), indexModel(after));
    expect(need(rename)).toBe(false);
    expect(need(horizon)).toBe(false);
    expect(need(move)).toBe(true);
    expect(need(calendar)).toBe(true);
    expect(need(cube)).toBe(true);
  });
});
