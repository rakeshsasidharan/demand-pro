import type { AttributeMeasure, TimeConfiguration } from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import { ValueCounts } from '../event_log/value_counts';
import { ModelConstraintError, ModelValidationError, NotFoundError } from '../model/errors';
import type { AttributeChange } from './attribute_changes';
import type {
  AttributeModelDocument,
  StandardAttributeDimension,
  TimeAttributeDimension,
} from './attribute_document';
import * as changes from './attribute_model_changes';
import { convertToAttributes } from './convert_attributes';
import { buildDemoDocument } from './test_support';
import {
  validateAttributeDocument,
  validateAttributeTransition,
} from './validate_attribute_document';

/**
 * The cube, measure, worksheet, scenario and time changes on the attribute document (#253), on
 * the converted demo model: Product (Category, Family, Group) × Location (Region, Group), one
 * cube DEMAND with every combination, UNITS, FORECAST (overrides UNITS) and PRICE (weighted by
 * UNITS), one worksheet and the Baseline scenario.
 */

const demo = (): AttributeModelDocument => convertToAttributes(buildDemoDocument()).document;

function standard(document: AttributeModelDocument, code: string): StandardAttributeDimension {
  return document.dimensions.find(
    (dimension) => dimension.kind === 'standard' && dimension.code === code,
  ) as StandardAttributeDimension;
}

function time(document: AttributeModelDocument): TimeAttributeDimension {
  return document.dimensions.find(
    (dimension) => dimension.kind === 'time',
  ) as TimeAttributeDimension;
}

function measure(document: AttributeModelDocument, code: string): AttributeMeasure {
  return document.measures.find((candidate) => candidate.code === code) as AttributeMeasure;
}

/** The change's document as N+1 passes the document and transition rules of `prepare`. */
function valid<T>(before: AttributeModelDocument, change: AttributeChange<T>): void {
  const next = { ...change.document, modelVersion: before.modelVersion + 1 };
  validateAttributeTransition(before, next);
  validateAttributeDocument(next);
}

const NUMBER_FORMAT = {
  decimals: 0,
  thousandsSeparator: true,
  negativeStyle: 'minus',
  nullDisplay: '—',
} as const;

describe('cube changes on the attribute document', () => {
  it('creates a cube over standard dimensions, with no intersections yet', () => {
    const document = demo();
    const product = standard(document, 'PRODUCT');
    const change = changes.createCube(document, {
      code: 'PRICING',
      name: 'Pricing',
      dimensionIds: [product.id],
    });
    expect(change.result).toEqual({
      id: String(document.nextId.cube),
      code: 'PRICING',
      name: 'Pricing',
      dimensionIds: [product.id],
    });
    expect(change.change).toMatchObject({ entity: 'cube', action: 'create' });
    expect(change.document.cubes.at(-1)?.intersections).toEqual({ ids: [], members: [[]] });
    valid(document, change);
    expect(() =>
      changes.createCube(document, { code: 'T', name: 'T', dimensionIds: [time(document).id] }),
    ).toThrow(ModelValidationError);
    expect(() =>
      changes.createCube(document, { code: 'T', name: 'T', dimensionIds: ['999'] }),
    ).toThrow(ModelValidationError);
  });

  it('renames a cube, and changes nothing for the same name', () => {
    const document = demo();
    const cube = document.cubes[0]!;
    const renamed = changes.updateCube(document, cube.id, { name: 'Demand plan' });
    expect(renamed.change?.summary).toEqual({
      changes: { name: { from: cube.name, to: 'Demand plan' } },
    });
    expect(renamed.guard).toBeUndefined();
    valid(document, renamed);
    expect(changes.updateCube(document, cube.id, { name: cube.name }).change).toBeUndefined();
    expect(() => changes.updateCube(document, '999', { name: 'x' })).toThrow(NotFoundError);
  });

  it('refuses a dimension change on a cube with intersections, listing its values (D16)', () => {
    const document = demo();
    const cube = document.cubes[0]!;
    const change = changes.updateCube(document, cube.id, {
      dimensionIds: [cube.dimensionIds[0]!],
    });
    expect(change.guard).toBeDefined();
    const units = measure(document, 'UNITS');
    let error: unknown;
    try {
      change.guard?.(ValueCounts.from([[units.id, cube.intersections.ids[0]!, 3]]));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ModelConstraintError);
    expect((error as ModelConstraintError).message).toMatch(/cannot be removed/);
    expect((error as ModelConstraintError).details).toMatchObject({
      blocking: [
        { kind: 'intersections', count: cube.intersections.ids.length },
        { kind: 'measure_values', code: 'UNITS', count: 3 },
      ],
    });
  });

  it('changes the dimensions of a cube without intersections', () => {
    const document = demo();
    const product = standard(document, 'PRODUCT');
    const location = standard(document, 'LOCATION');
    const created = changes.createCube(document, {
      code: 'PRICING',
      name: 'Pricing',
      dimensionIds: [product.id],
    });
    const changed = changes.updateCube(created.document, created.result.id, {
      dimensionIds: [product.id, location.id],
    });
    expect(changed.result.dimensionIds).toEqual([product.id, location.id]);
    expect(changed.document.cubes.at(-1)?.intersections.members).toEqual([[], []]);
    expect(changed.guard).toBeUndefined();
  });

  it('deletes a cube without measures, and refuses one that has measures', () => {
    const document = demo();
    let error: unknown;
    try {
      changes.deleteCube(document, document.cubes[0]!.id);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ModelConstraintError);
    expect((error as ModelConstraintError).details).toMatchObject({
      blocking: [{ kind: 'measure', code: 'UNITS' }, { code: 'FORECAST' }, { code: 'PRICE' }],
    });
    const created = changes.createCube(document, {
      code: 'EMPTY',
      name: 'Empty',
      dimensionIds: [standard(document, 'PRODUCT').id],
    });
    const deleted = changes.deleteCube(created.document, created.result.id);
    expect(deleted.document.cubes).toHaveLength(document.cubes.length);
    expect(deleted.change).toMatchObject({ entity: 'cube', action: 'delete' });
  });

  it('generates every combination of the selected main items, keeping existing ones (D17)', () => {
    const document = demo();
    const product = standard(document, 'PRODUCT');
    const location = standard(document, 'LOCATION');
    const created = changes.createCube(document, {
      code: 'PRICING',
      name: 'Pricing',
      dimensionIds: [product.id, location.id],
    });
    const cubeId = created.result.id;
    const items = product.mainItems.ids.slice(0, 3);
    const sites = location.mainItems.ids.slice(0, 2);
    const generated = changes.generateIntersections(created.document, cubeId, {
      selections: [[items[2]!, items[0]!, items[1]!, items[0]!], sites],
    });
    expect(generated.result).toEqual({ combinations: 6, created: 6, alreadyExisting: 0 });
    const cube = generated.document.cubes.find((candidate) => candidate.id === cubeId)!;
    // Main item order, whatever the order of the selection.
    expect(cube.intersections.members[0]).toEqual([
      items[0],
      items[0],
      items[1],
      items[1],
      items[2],
      items[2],
    ]);
    expect(cube.intersections.ids[0]).toBe(String(document.nextId.intersection));
    expect(generated.change).toMatchObject({
      entity: 'intersection',
      entityId: cubeId,
      action: 'generate',
      summary: { cubeId, combinations: 6, created: 6, alreadyExisting: 0 },
    });
    valid(created.document, generated);

    const again = changes.generateIntersections(generated.document, cubeId, {
      selections: [items, location.mainItems.ids],
    });
    expect(again.result).toEqual({ combinations: 12, created: 6, alreadyExisting: 6 });
    const nothing = changes.generateIntersections(again.document, cubeId, {
      selections: [items, sites],
    });
    expect(nothing.change).toBeUndefined();
    expect(nothing.result).toEqual({ combinations: 6, created: 0, alreadyExisting: 6 });

    expect(() =>
      changes.generateIntersections(created.document, cubeId, { selections: [items] }),
    ).toThrow(/one list per cube dimension/);
    expect(() =>
      changes.generateIntersections(created.document, cubeId, { selections: [sites, sites] }),
    ).toThrow(/not a main item of dimension PRODUCT/);
  });
});

describe('measure changes on the attribute document', () => {
  const units = {
    code: 'ORDERS',
    name: 'Orders',
    cubeId: '1',
    aggregation: { default: 'sum' as const },
    numberFormat: NUMBER_FORMAT,
  };

  it('adds a measure, which is always allowed (D16), with no editable levels', () => {
    const document = demo();
    const change = changes.createMeasure(document, units, () => false);
    expect(change.result).toMatchObject({
      id: String(document.nextId.measure),
      code: 'ORDERS',
      editable: false,
      spreadFallback: 'equal',
      displayOrder: Math.max(...document.measures.map((m) => m.displayOrder)) + 1,
    });
    expect(change.result).not.toHaveProperty('editableLevels');
    expect(change.change).toMatchObject({ entity: 'measure', action: 'create' });
    expect(change.guard).toBeUndefined();
    valid(document, change);
  });

  it('checks the definition against the cube and the aggregator registry', () => {
    const document = demo();
    expect(() =>
      changes.createMeasure(
        document,
        { ...units, aggregation: { default: 'weightedAverage', weightMeasureId: '999' } },
        () => false,
      ),
    ).toThrow(ModelValidationError);
    expect(() =>
      changes.createMeasure(
        document,
        { ...units, aggregation: { default: 'custom', customAggregator: 'median' } },
        () => false,
      ),
    ).toThrow(/not registered/);
    expect(
      changes.createMeasure(
        document,
        { ...units, aggregation: { default: 'custom', customAggregator: 'median' } },
        (name) => name === 'median',
      ).result.aggregation,
    ).toEqual({ default: 'custom', customAggregator: 'median' });
    expect(() => changes.createMeasure(document, { ...units, cubeId: '999' }, () => false)).toThrow(
      NotFoundError,
    );
  });

  it('updates a measure, clears its validation with null, and changes nothing when equal', () => {
    const document = demo();
    const price = measure(document, 'PRICE');
    const updated = changes.updateMeasure(
      document,
      price.id,
      { name: 'Average price', validation: { min: 0 } },
      () => false,
    );
    expect(updated.result).toMatchObject({ name: 'Average price', validation: { min: 0 } });
    expect(updated.guard).toBeUndefined();
    const cleared = changes.updateMeasure(
      updated.document,
      price.id,
      { validation: null },
      () => false,
    );
    expect(cleared.result).not.toHaveProperty('validation');
    expect(
      changes.updateMeasure(document, price.id, { name: price.name }, () => false).change,
    ).toBeUndefined();
  });

  it('refuses to move a measure with values or references to another cube (D16)', () => {
    const document = demo();
    const created = changes.createCube(document, {
      code: 'OTHER',
      name: 'Other',
      dimensionIds: document.cubes[0]!.dimensionIds,
    });
    const unitsMeasure = measure(document, 'UNITS');
    const moved = changes.updateMeasure(
      created.document,
      unitsMeasure.id,
      { cubeId: created.result.id },
      () => false,
    );
    let error: unknown;
    try {
      moved.guard?.(ValueCounts.from([[unitsMeasure.id, '1', 4]]));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ModelConstraintError);
    expect((error as ModelConstraintError).details).toMatchObject({
      blocking: [
        { kind: 'measure_values', code: 'UNITS', count: 4 },
        { kind: 'override_measure', code: 'FORECAST' },
        { kind: 'weight_measure', code: 'PRICE' },
      ],
    });
  });

  it('deletes a measure only without values, references and worksheets (D16)', () => {
    const document = demo();
    const unitsMeasure = measure(document, 'UNITS');
    const blocked = changes.deleteMeasure(document, unitsMeasure.id);
    expect(() => blocked.guard?.(new ValueCounts())).toThrow(ModelConstraintError);
    let error: unknown;
    try {
      blocked.guard?.(ValueCounts.from([[unitsMeasure.id, '1', 2]]));
    } catch (caught) {
      error = caught;
    }
    const kinds = (
      (error as ModelConstraintError).details as { blocking: { kind: string }[] }
    ).blocking.map((entry) => entry.kind);
    expect(kinds).toEqual(
      expect.arrayContaining(['measure_values', 'weight_measure', 'override_measure', 'worksheet']),
    );

    const price = measure(document, 'PRICE');
    const deleted = changes.deleteMeasure(document, price.id);
    expect(() => deleted.guard?.(new ValueCounts())).not.toThrow();
    expect(() => deleted.guard?.(ValueCounts.from([[price.id, '1', 1]]))).toThrow(/still in use/);
    expect(deleted.document.measures.map((m) => m.code)).toEqual(['UNITS', 'FORECAST']);
    valid(document, deleted);
    expect(() => changes.deleteMeasure(document, '999')).toThrow(NotFoundError);
  });
});

describe('worksheet changes on the attribute document', () => {
  function input(document: AttributeModelDocument) {
    const product = standard(document, 'PRODUCT');
    const location = standard(document, 'LOCATION');
    const periods = time(document).members.ids;
    return {
      name: 'By family',
      rows: [
        { dimensionId: product.id, attributeId: product.attributes[1]!.id },
        { dimensionId: location.id, attributeId: location.mainItem.attributeId },
      ],
      measureIds: [measure(document, 'UNITS').id],
      horizon: { startPeriodId: periods[0]!, endPeriodId: periods.at(-1)! },
      defaultView: { rowDepth: 1, timeDepth: 2 },
    };
  }

  it('creates a worksheet with row attributes in nesting order (D28)', () => {
    const document = demo();
    const change = changes.createWorksheet(document, input(document));
    expect(change.result).toMatchObject({
      id: String(document.nextId.worksheet),
      name: 'By family',
      rows: input(document).rows,
      hideNonDimensionedMeasures: false,
    });
    expect(change.change).toEqual({
      entity: 'worksheet',
      entityId: change.result.id,
      action: 'create',
      summary: { name: 'By family', measures: 1 },
    });
    valid(document, change);
  });

  it('answers model_invalid for rows, measures, depths and horizons the model does not have', () => {
    const document = demo();
    const base = input(document);
    const product = standard(document, 'PRODUCT');
    const location = standard(document, 'LOCATION');
    const cases: [string, Record<string, unknown>, RegExp][] = [
      [
        'an attribute of another dimension',
        { rows: [{ dimensionId: product.id, attributeId: location.attributes[0]!.id }] },
        /neither an attribute nor the main item/,
      ],
      [
        'the time dimension',
        { rows: [{ dimensionId: time(document).id, attributeId: '1' }] },
        /column axis/,
      ],
      ['a missing dimension', { rows: [{ dimensionId: '999', attributeId: '1' }] }, /999/],
      ['a row attribute twice', { rows: [base.rows[0], base.rows[0]] }, /listed more than once/],
      [
        'a row depth past the rows',
        { defaultView: { rowDepth: 3, timeDepth: 1 } },
        /row depth cannot exceed/,
      ],
      ['a time depth past the week', { defaultView: { rowDepth: 1, timeDepth: 5 } }, /deepest/],
      ['a missing measure', { measureIds: ['999'] }, /measure "999" does not exist/],
      [
        'a reversed horizon',
        {
          horizon: {
            startPeriodId: base.horizon.endPeriodId,
            endPeriodId: base.horizon.startPeriodId,
          },
        },
        /ends before it starts/,
      ],
      [
        'a missing period',
        { horizon: { startPeriodId: '99999', endPeriodId: base.horizon.endPeriodId } },
        /period "99999" does not exist/,
      ],
    ];
    for (const [what, patch, message] of cases) {
      expect(() => changes.createWorksheet(document, { ...base, ...patch } as never), what).toThrow(
        message,
      );
    }
  });

  it('refuses rows on a dimension none of its cubes has', () => {
    const document = demo();
    const product = standard(document, 'PRODUCT');
    const pricing = changes.createCube(document, {
      code: 'PRICING',
      name: 'Pricing',
      dimensionIds: [product.id],
    });
    const withMeasure = changes.createMeasure(
      pricing.document,
      {
        code: 'LIST',
        name: 'List price',
        cubeId: pricing.result.id,
        aggregation: { default: 'average' },
        numberFormat: NUMBER_FORMAT,
      },
      () => false,
    );
    expect(() =>
      changes.createWorksheet(withMeasure.document, {
        ...input(document),
        measureIds: [withMeasure.result.id],
      }),
    ).toThrow(/in none of the worksheet's cubes/);
  });

  it('updates its rows and name, and deletes it', () => {
    const document = demo();
    const worksheet = document.worksheets[0]!;
    const product = standard(document, 'PRODUCT');
    const rows = [{ dimensionId: product.id, attributeId: product.mainItem.attributeId }];
    const updated = changes.updateWorksheet(document, worksheet.id, {
      rows,
      defaultView: { rowDepth: 1, timeDepth: 1 },
    });
    expect(updated.result.rows).toEqual(rows);
    expect(updated.change?.summary).toMatchObject({
      changes: { rows: { from: worksheet.rows, to: rows } },
    });
    valid(document, updated);
    expect(
      changes.updateWorksheet(document, worksheet.id, { name: worksheet.name }).change,
    ).toBeUndefined();
    const deleted = changes.deleteWorksheet(document, worksheet.id);
    expect(deleted.document.worksheets).toEqual([]);
    expect(deleted.change).toMatchObject({ action: 'delete', summary: { name: worksheet.name } });
    expect(() => changes.deleteWorksheet(document, '999')).toThrow(NotFoundError);
  });
});

describe('scenario changes on the attribute document', () => {
  it('creates a scenario with its genesis, and renames it', () => {
    const document = demo();
    const created = changes.createScenario(document, { code: 'WORK', name: 'Working' });
    const id = String(document.nextId.scenario);
    expect(created.result).toEqual({
      id,
      code: 'WORK',
      name: 'Working',
      isDefault: false,
      status: 'active',
    });
    expect(created.newScenario).toEqual({ scenarioId: id });
    expect(created.change).toMatchObject({ entity: 'scenario', action: 'create' });
    valid(document, created);
    const renamed = changes.updateScenario(created.document, id, { name: 'Working plan' });
    expect(renamed.change?.summary).toEqual({
      changes: { name: { from: 'Working', to: 'Working plan' } },
    });
    const moved = changes.updateScenario(renamed.document, id, { isDefault: true });
    expect(moved.document.scenarios.map((scenario) => scenario.isDefault)).toEqual([false, true]);
  });

  it('refuses to archive the default scenario', () => {
    const document = demo();
    expect(() =>
      changes.updateScenario(document, document.scenarios[0]!.id, { status: 'archived' }),
    ).toThrow(ModelConstraintError);
    expect(() => changes.updateScenario(document, '999', { name: 'x' })).toThrow(NotFoundError);
  });

  it('copies a scenario: the copy names its source and completes with what it carried', () => {
    const document = demo();
    const source = document.scenarios[0]!;
    const copy = changes.copyScenario(document, source.id, { code: 'COPY', name: 'Copy' });
    expect(copy.newScenario).toMatchObject({ copyFrom: source.id });
    expect(copy.result.scenario.isDefault).toBe(false);
    const completed = copy.newScenario?.complete?.({ copiedValues: 12, copiedHolds: 2 });
    expect(completed?.result.copiedValues).toBe(12);
    expect(completed?.change).toMatchObject({
      action: 'copy',
      summary: { sourceId: source.id, sourceCode: source.code, copiedValues: 12, copiedHolds: 2 },
    });
    expect(() => changes.copyScenario(document, '999', { code: 'X', name: 'X' })).toThrow(
      NotFoundError,
    );
  });
});

describe('time configuration changes on the attribute document', () => {
  const config = (document: AttributeModelDocument, patch: Partial<TimeConfiguration>) => ({
    ...document.time,
    ...patch,
  });

  it('extends the horizon with new periods, keeping every existing id', () => {
    const document = demo();
    const before = time(document);
    const change = changes.updateTimeConfiguration(
      document,
      config(document, { horizonEndYear: 2028 }),
    );
    const after = time(change.document);
    expect(change.result.addedMembers).toBeGreaterThan(60);
    expect(change.result.removedMembers).toBe(0);
    expect(after.members.ids.slice(0, before.members.ids.length)).toEqual(before.members.ids);
    const year = after.members.codes.indexOf('Y2028');
    expect(after.members.ids[year]).toBe(String(document.nextId.member));
    expect(after.members.parentIds[year]).toBeNull();
    const quarter = after.members.codes.indexOf('Y2028-Q1');
    expect(after.members.parentIds[quarter]).toBe(after.members.ids[year]);
    expect(after.members.levels[quarter]).toBe('quarter');
    expect(change.change).toMatchObject({
      entity: 'time_configuration',
      action: 'update',
      summary: { changes: { horizonEndYear: { from: 2027, to: 2028 } } },
    });
    expect(change.guard).toBeUndefined();
    valid(document, change);
  });

  it('sets the closed-through date by re-deriving period status', () => {
    const document = demo();
    const change = changes.updateTimeConfiguration(
      document,
      config(document, { closedThrough: '2026-03-31' }),
    );
    expect(change.result.addedMembers).toBe(0);
    expect(change.result.statusChanges).toBeGreaterThan(10);
    const after = time(change.document);
    expect(after.members.statuses[after.members.codes.indexOf('Y2026-Q1')]).toBe('closed');
    expect(after.members.statuses[after.members.codes.indexOf('Y2026-Q2')]).toBe('open');
    expect(change.document.time.closedThrough).toBe('2026-03-31');
    valid(document, change);
  });

  it('changes nothing for the same configuration, and refuses a shrinking horizon', () => {
    const document = demo();
    expect(changes.updateTimeConfiguration(document, document.time).change).toBeUndefined();
    expect(() =>
      changes.updateTimeConfiguration(document, config(document, { horizonEndYear: 2026 })),
    ).toThrow(ModelConstraintError);
  });

  it('regenerates the calendar under fresh ids for a new type, unless data blocks it (D16)', () => {
    const document = demo();
    const fiscal = config(document, {
      type: 'fiscal_445',
      fiscalYearStart: { month: 2, weekday: 1 },
    });
    const change = changes.updateTimeConfiguration(document, fiscal);
    expect(change.result.removedMembers).toBe(time(document).members.ids.length);
    const ids = new Set(time(document).members.ids);
    expect(time(change.document).members.ids.some((id) => ids.has(id))).toBe(false);
    // The demo worksheet has a horizon on today's calendar.
    expect(() => change.guard?.(new ValueCounts())).toThrow(/worksheet/);
    const unitsId = measure(document, 'UNITS').id;
    let error: unknown;
    try {
      change.guard?.(ValueCounts.from([[unitsId, '1', 7]]));
    } catch (caught) {
      error = caught;
    }
    expect((error as ModelConstraintError).details).toMatchObject({
      blocking: [{ kind: 'measure_values', code: 'UNITS', count: 7 }, { kind: 'worksheet' }],
    });

    const bare = { ...document, worksheets: [] };
    const allowed = changes.updateTimeConfiguration(bare, fiscal);
    expect(() => allowed.guard?.(new ValueCounts())).not.toThrow();
    valid(bare, allowed);
  });
});
