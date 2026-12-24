import type { CreateMeasure, MeasureDefinition } from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import { ScenarioReplica } from '../event_log/scenario_replica';
import { cellCountSource, editCells } from '../event_log/test_support';
import { countsAt } from '../event_log/value_counts';
import { ModelError } from '../model/errors';
import type { ModelDocument } from './document';
import {
  buildDemoDocument,
  changeHarness,
  dimensionByCode,
  documentCellMachine,
  memberIdByCode,
  type ChangeHarness,
} from './test_support';

/**
 * The admin changes of #144 on the memory stores: cubes and intersections, measures,
 * worksheets, the time configuration and scenarios, with their guards.
 */

const ACTOR = 'ada@example.test';

async function failure(call: Promise<unknown>): Promise<ModelError> {
  const error = await call.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ModelError);
  return error as ModelError;
}

function blockingOf(error: ModelError): { kind: string; code?: string; count: number }[] {
  return (error.details as { blocking: { kind: string; code?: string; count: number }[] }).blocking;
}

function measureByCode(document: ModelDocument, code: string): MeasureDefinition {
  const measure = document.measures.find((candidate) => candidate.code === code);
  if (measure === undefined) {
    throw new Error(`no measure ${code}`);
  }
  return measure;
}

const NUMBER = {
  decimals: 0,
  thousandsSeparator: true,
  negativeStyle: 'minus' as const,
  nullDisplay: '—',
};

function measureInput(cubeId: string, code: string): CreateMeasure {
  return { code, name: code, cubeId, aggregation: { default: 'sum' }, numberFormat: NUMBER };
}

function demand(h: ChangeHarness): ModelDocument['cubes'][number] {
  return h.document.cubes[0]!;
}

describe('cubes and intersections', () => {
  it('creates a cube on standard dimensions and refuses the time dimension', async () => {
    const h = await changeHarness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const time = dimensionByCode(h.document, 'TIME');
    const created = await h.service.createCube(ACTOR, {
      code: 'SUPPLY',
      name: 'Supply',
      dimensionIds: [product.id],
    });
    expect(created).toMatchObject({
      modelVersion: 2,
      data: { code: 'SUPPLY', dimensionIds: [product.id] },
    });
    const timed = await failure(
      h.service.createCube(ACTOR, { code: 'X', name: 'X', dimensionIds: [time.id] }),
    );
    expect(timed.statusCode).toBe(422);
    expect(timed.message).toBe(
      'dimensionIds[0]: time is implicit in every cube and cannot be listed (D14)',
    );
    const missing = await failure(
      h.service.createCube(ACTOR, { code: 'X', name: 'X', dimensionIds: ['9999'] }),
    );
    expect(missing.message).toBe('dimensionIds[0]: dimension "9999" does not exist');
  });

  it('fixes the dimensions of a cube with intersections, listing its data', async () => {
    const units = buildDemoDocument().measures[0]!.id;
    const document = buildDemoDocument();
    const h = await changeHarness([[units, document.cubes[0]!.intersections.ids[0]!, 3]], document);
    const cube = demand(h);
    const error = await failure(
      h.service.updateCube(ACTOR, cube.id, { dimensionIds: [...cube.dimensionIds].reverse() }),
    );
    expect(error.statusCode).toBe(409);
    expect(error.message).toBe('The dimensions of cube DEMAND cannot change while it has data');
    expect(blockingOf(error)).toEqual([
      {
        kind: 'intersections',
        id: cube.id,
        code: 'DEMAND',
        count: 48,
        description: 'cube DEMAND has 48 intersections',
      },
      {
        kind: 'measure_values',
        id: units,
        code: 'UNITS',
        count: 3,
        description: 'measure UNITS has 3 values',
      },
    ]);
    const removed = await failure(
      h.service.updateCube(ACTOR, cube.id, { dimensionIds: [cube.dimensionIds[0]!] }),
    );
    expect(removed.message).toBe(
      'A dimension cannot be removed from cube DEMAND while it has data',
    );
    expect((await h.log.modelHead()).version).toBe(1);

    const renamed = await h.service.updateCube(ACTOR, cube.id, { name: 'Demand plan' });
    expect(renamed.data).toMatchObject({ name: 'Demand plan', dimensionIds: cube.dimensionIds });
  });

  it('changes the dimensions of a cube without intersections, unless its measures depend on them', async () => {
    const h = await changeHarness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const location = dimensionByCode(h.document, 'LOCATION');
    const created = await h.service.createCube(ACTOR, {
      code: 'SUPPLY',
      name: 'Supply',
      dimensionIds: [product.id],
    });
    const changed = await h.service.updateCube(ACTOR, created.data.id, {
      dimensionIds: [product.id, location.id],
    });
    expect(changed.data.dimensionIds).toEqual([product.id, location.id]);
    await h.service.createMeasure(ACTOR, {
      ...measureInput(created.data.id, 'STOCK'),
      editable: true,
      editableLevels: { [location.id]: [location.levels[1]!.id] },
    });
    const broken = await failure(
      h.service.updateCube(ACTOR, created.data.id, { dimensionIds: [product.id] }),
    );
    expect(broken.statusCode).toBe(409);
    expect(broken.message).toBe('Measures of cube SUPPLY depend on its current dimensions');
    expect(blockingOf(broken)[0]).toMatchObject({ kind: 'measure', code: 'STOCK' });
  });

  it('deletes a cube only once it has no measures', async () => {
    const h = await changeHarness();
    const blocked = await failure(h.service.deleteCube(ACTOR, demand(h).id));
    expect(blocked.statusCode).toBe(409);
    expect(blocked.message).toBe('Cube DEMAND still has measures');
    expect(blockingOf(blocked).map((b) => b.code)).toEqual(['UNITS', 'FORECAST', 'PRICE']);
    const product = dimensionByCode(h.document, 'PRODUCT');
    const created = await h.service.createCube(ACTOR, {
      code: 'SUPPLY',
      name: 'Supply',
      dimensionIds: [product.id],
    });
    expect(await h.service.deleteCube(ACTOR, created.data.id)).toEqual({
      data: null,
      modelVersion: 3,
    });
  });

  it('generates the combinations of the selected leaves and keeps existing ones', async () => {
    const h = await changeHarness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const location = dimensionByCode(h.document, 'LOCATION');
    const cube = await h.service.createCube(ACTOR, {
      code: 'SUPPLY',
      name: 'Supply',
      dimensionIds: [product.id, location.id],
    });
    const family1 = memberIdByCode(h.document, 'PRODUCT', 'PRODUCT-1-1');
    const region = memberIdByCode(h.document, 'LOCATION', 'LOCATION-0-0');
    const first = await h.service.generateIntersections(ACTOR, cube.data.id, {
      selections: [[family1], [region]],
    });
    expect(first).toEqual({
      data: { combinations: 8, created: 8, alreadyExisting: 0 },
      modelVersion: 3,
    });
    expect((await h.log.modelHead()).change).toMatchObject({
      entity: 'intersection',
      entityId: cube.data.id,
      action: 'generate',
      summary: { cubeId: cube.data.id, combinations: 8, created: 8, alreadyExisting: 0 },
    });
    const root = memberIdByCode(h.document, 'PRODUCT', 'ALL');
    const second = await h.service.generateIntersections(ACTOR, cube.data.id, {
      selections: [[root], [region]],
    });
    expect(second.data).toEqual({ combinations: 48, created: 40, alreadyExisting: 8 });
    const again = await h.service.generateIntersections(ACTOR, cube.data.id, {
      selections: [[root], [region]],
    });
    expect(again).toEqual({
      data: { combinations: 48, created: 0, alreadyExisting: 48 },
      modelVersion: 4,
    });
  });

  it('refuses a selection of the wrong shape or from another dimension', async () => {
    const h = await changeHarness();
    const cube = demand(h);
    const region = memberIdByCode(h.document, 'LOCATION', 'LOCATION-0-0');
    const shape = await failure(
      h.service.generateIntersections(ACTOR, cube.id, { selections: [[region]] }),
    );
    expect(shape.statusCode).toBe(422);
    expect(shape.message).toBe('selections needs one list per cube dimension (2), got 1');
    const product = dimensionByCode(h.document, 'PRODUCT');
    const other = await failure(
      h.service.generateIntersections(ACTOR, cube.id, { selections: [[region], [region]] }),
    );
    expect(other.message).toBe(
      `selections[0]: every member must belong to dimension "${product.id}"`,
    );
  });
});

describe('measures', () => {
  it('creates a measure after the others and renames it', async () => {
    const h = await changeHarness();
    const created = await h.service.createMeasure(ACTOR, measureInput(demand(h).id, 'RETURNS'));
    expect(created.data).toMatchObject({
      code: 'RETURNS',
      displayOrder: 3,
      editable: false,
      spreadFallback: 'equal',
    });
    expect((await h.log.modelHead()).change).toEqual({
      user: ACTOR,
      entity: 'measure',
      entityId: created.data.id,
      action: 'create',
      summary: {
        code: 'RETURNS',
        name: 'RETURNS',
        cubeId: demand(h).id,
        aggregation: { default: 'sum' },
      },
    });
    const renamed = await h.service.updateMeasure(ACTOR, created.data.id, { name: 'Returns' });
    expect(renamed.data.name).toBe('Returns');
  });

  it('refuses an unregistered custom aggregator and an unknown editable level', async () => {
    const h = await changeHarness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const custom = await failure(
      h.service.createMeasure(ACTOR, {
        ...measureInput(demand(h).id, 'CUSTOM'),
        aggregation: { default: 'custom', customAggregator: 'median' },
      }),
    );
    expect(custom.statusCode).toBe(422);
    expect(custom.message).toBe(
      'Invalid measure: aggregation.customAggregator: custom aggregator "median" is not registered',
    );
    const level = await failure(
      h.service.createMeasure(ACTOR, {
        ...measureInput(demand(h).id, 'LEVELS'),
        editable: true,
        editableLevels: { [product.id]: ['9999'] },
      }),
    );
    expect(level.statusCode).toBe(422);
    expect(level.message).toContain('level "9999" does not belong to dimension');
  });

  it('blocks deleting a measure that holds values or that others use', async () => {
    const document = buildDemoDocument();
    const units = measureByCode(document, 'UNITS');
    const h = await changeHarness(
      [[units.id, document.cubes[0]!.intersections.ids[0]!, 2]],
      document,
    );
    const error = await failure(h.service.deleteMeasure(ACTOR, units.id));
    expect(error.statusCode).toBe(409);
    expect(error.message).toBe('Measure UNITS is still in use');
    expect(blockingOf(error)).toEqual([
      {
        kind: 'measure_values',
        id: units.id,
        code: 'UNITS',
        count: 2,
        description: 'measure UNITS has 2 values',
      },
      {
        kind: 'override_measure',
        id: measureByCode(document, 'FORECAST').id,
        code: 'FORECAST',
        count: 1,
        description: 'measure FORECAST overrides this measure',
      },
      {
        kind: 'weight_measure',
        id: measureByCode(document, 'PRICE').id,
        code: 'PRICE',
        count: 1,
        description: 'measure PRICE uses this measure as its weight',
      },
      {
        kind: 'worksheet',
        id: document.worksheets[0]!.id,
        count: 1,
        description: 'worksheet "Demand plan" shows this measure',
      },
    ]);
    expect((await h.log.modelHead()).version).toBe(1);
  });

  it('deletes a measure whose cells were all cleared, edit history and all (§14.5)', async () => {
    const h = await changeHarness();
    const created = await h.service.createMeasure(ACTOR, measureInput(demand(h).id, 'RETURNS'));
    const cell = {
      measureId: created.data.id,
      intersectionId: demand(h).intersections.ids[0]!,
      week: 'w1',
    };
    const source = new ScenarioReplica(h.scenarioId, h.log, h.blobs, documentCellMachine);
    await source.commit({ epoch: 2, plan: editCells([{ ...cell, value: 5 }]) });
    const held = await failure(h.service.deleteMeasure(ACTOR, created.data.id));
    expect(blockingOf(held)).toEqual([
      expect.objectContaining({ kind: 'measure_values', code: 'RETURNS', count: 1 }),
    ]);
    await source.commit({ epoch: 2, plan: editCells([{ ...cell, value: null }]) });
    expect(await h.service.deleteMeasure(ACTOR, created.data.id)).toEqual({
      data: null,
      modelVersion: 3,
    });
  });

  it('checks the values of a measure that moves to another cube before its definition', async () => {
    const document = buildDemoDocument();
    const forecast = measureByCode(document, 'FORECAST');
    const intersection = document.cubes[0]!.intersections.ids[0]!;
    const h = await changeHarness([[forecast.id, intersection, 4]], document);
    const product = dimensionByCode(h.document, 'PRODUCT');
    const supply = await h.service.createCube(ACTOR, {
      code: 'SUPPLY',
      name: 'Supply',
      dimensionIds: [product.id],
    });
    const moved = await failure(
      h.service.updateMeasure(ACTOR, forecast.id, { cubeId: supply.data.id }),
    );
    expect(moved.statusCode).toBe(409);
    expect(moved.message).toBe(
      'Measure FORECAST cannot move to another cube (its dimensions would change)',
    );
    expect(blockingOf(moved)).toEqual([
      expect.objectContaining({ kind: 'measure_values', code: 'FORECAST', count: 4 }),
    ]);
  });
});

describe('worksheets', () => {
  it('creates, updates and deletes a worksheet', async () => {
    const h = await changeHarness();
    const template = h.document.worksheets[0]!;
    const created = await h.service.createWorksheet(ACTOR, {
      name: 'Second plan',
      rowDimensionIds: template.rowDimensionIds,
      measureIds: template.measureIds,
      horizon: template.horizon,
      defaultView: template.defaultView,
    });
    expect(created.data).toMatchObject({
      name: 'Second plan',
      slicerDimensionIds: [],
      hideNonDimensionedMeasures: false,
    });
    expect((await h.log.modelHead()).change?.summary).toEqual({
      name: 'Second plan',
      measures: 2,
    });
    const same = await h.service.updateWorksheet(ACTOR, created.data.id, { name: 'Second plan' });
    expect(same.modelVersion).toBe(2);
    const renamed = await h.service.updateWorksheet(ACTOR, created.data.id, { name: 'Other' });
    expect(renamed).toMatchObject({ modelVersion: 3, data: { name: 'Other' } });
    expect(await h.service.deleteWorksheet(ACTOR, created.data.id)).toEqual({
      data: null,
      modelVersion: 4,
    });
    expect((await failure(h.service.deleteWorksheet(ACTOR, created.data.id))).statusCode).toBe(404);
  });

  it('refuses unknown measures, the time dimension on rows and a reversed horizon', async () => {
    const h = await changeHarness();
    const worksheet = h.document.worksheets[0]!;
    const time = dimensionByCode(h.document, 'TIME');
    const measure = await failure(
      h.service.updateWorksheet(ACTOR, worksheet.id, { measureIds: ['9999'] }),
    );
    expect(measure.statusCode).toBe(422);
    expect(measure.message).toBe('Invalid worksheet: measureIds[0]: measure "9999" does not exist');
    const rows = await failure(
      h.service.updateWorksheet(ACTOR, worksheet.id, { rowDimensionIds: [time.id] }),
    );
    expect(rows.statusCode).toBe(422);
    expect(rows.details).toEqual(
      expect.arrayContaining([
        {
          path: 'rowDimensionIds[0]',
          message: 'the time dimension is always the column axis (D10)',
        },
      ]),
    );
    const reversed = await failure(
      h.service.updateWorksheet(ACTOR, worksheet.id, {
        horizon: {
          startPeriodId: worksheet.horizon.endPeriodId,
          endPeriodId: worksheet.horizon.startPeriodId,
        },
      }),
    );
    expect(reversed.message).toBe('Invalid worksheet: horizon: the horizon ends before it starts');
  });
});

describe('time configuration', () => {
  it('extends the horizon with new periods and keeps the existing ids', async () => {
    const h = await changeHarness();
    const before = dimensionByCode(h.document, 'TIME').members;
    const result = await h.service.updateTimeConfiguration(ACTOR, {
      ...h.document.time,
      horizonEndYear: h.document.time.horizonEndYear + 1,
    });
    expect(result.modelVersion).toBe(2);
    expect(result.data.removedMembers).toBe(0);
    expect(result.data.addedMembers).toBeGreaterThan(52);
    const after = dimensionByCode((await h.service.current()).document, 'TIME').members;
    expect(after.ids.slice(0, before.ids.length)).toEqual(before.ids);
    expect((await h.log.modelHead()).change).toMatchObject({
      entity: 'time_configuration',
      entityId: '1',
      action: 'update',
    });
    const same = await h.service.updateTimeConfiguration(ACTOR, result.data.configuration);
    expect(same.modelVersion).toBe(2);
  });

  it('only extends the horizon', async () => {
    const h = await changeHarness();
    const error = await failure(
      h.service.updateTimeConfiguration(ACTOR, {
        ...h.document.time,
        horizonEndYear: h.document.time.horizonStartYear,
      }),
    );
    expect(error.statusCode).toBe(409);
    expect(error.message).toBe('The horizon can only be extended');
  });

  it('re-derives period status from the closed-through date', async () => {
    const h = await changeHarness();
    const result = await h.service.updateTimeConfiguration(ACTOR, {
      ...h.document.time,
      closedThrough: `${String(h.document.time.horizonStartYear)}-03-31`,
    });
    expect(result.data.statusChanges).toBeGreaterThan(0);
    expect(result.data.addedMembers).toBe(0);
    expect(result.data.configuration.closedThrough).toBe(
      `${String(h.document.time.horizonStartYear)}-03-31`,
    );
  });

  it('blocks a calendar structure change while values or worksheet horizons exist', async () => {
    const document = buildDemoDocument();
    const units = measureByCode(document, 'UNITS');
    const h = await changeHarness(
      [[units.id, document.cubes[0]!.intersections.ids[0]!, 1]],
      document,
    );
    const error = await failure(
      h.service.updateTimeConfiguration(ACTOR, { ...h.document.time, weekStartDay: 7 }),
    );
    expect(error.statusCode).toBe(409);
    expect(error.message).toBe(
      'The calendar type, fiscal year start and week start cannot change while values or worksheet horizons exist',
    );
    expect(blockingOf(error).map((b) => b.kind)).toEqual(['measure_values', 'worksheet']);
  });

  it('regenerates the calendar under fresh ids when nothing depends on it', async () => {
    const h = await changeHarness();
    await h.service.deleteWorksheet(ACTOR, h.document.worksheets[0]!.id);
    const before = dimensionByCode(h.document, 'TIME').members;
    const result = await h.service.updateTimeConfiguration(ACTOR, {
      ...h.document.time,
      weekStartDay: 7,
    });
    expect(result.data.removedMembers).toBe(before.ids.length - 1);
    expect(result.data.addedMembers).toBeGreaterThan(0);
    const after = dimensionByCode((await h.service.current()).document, 'TIME').members;
    const kept = after.ids.filter((id) => before.ids.includes(id));
    expect(kept).toEqual([before.ids[before.parentIds.indexOf(null)]]);
  });
});

describe('scenarios', () => {
  it('creates a scenario with its genesis in the switch', async () => {
    const h = await changeHarness();
    const created = await h.service.createScenario(ACTOR, { code: 'UPSIDE', name: 'Upside' });
    expect(created).toMatchObject({
      modelVersion: 2,
      data: { code: 'UPSIDE', isDefault: false, status: 'active' },
    });
    expect(h.log.history(created.data.id).map((entry) => [entry.kind, entry.epoch])).toEqual([
      ['genesis', 2],
    ]);
  });

  it('moves the default and refuses to archive it', async () => {
    const h = await changeHarness();
    const created = await h.service.createScenario(ACTOR, { code: 'UPSIDE', name: 'Upside' });
    const archived = await failure(
      h.service.updateScenario(ACTOR, h.scenarioId, { status: 'archived' }),
    );
    expect(archived.statusCode).toBe(409);
    expect(archived.message).toBe(
      'Scenario BASE is the default scenario: make another scenario the default before archiving it',
    );
    const moved = await h.service.updateScenario(ACTOR, created.data.id, { isDefault: true });
    expect(moved.data.isDefault).toBe(true);
    const scenarios = (await h.service.current()).document.scenarios;
    expect(scenarios.filter((s) => s.isDefault).map((s) => s.id)).toEqual([created.data.id]);
    const nowArchived = await h.service.updateScenario(ACTOR, h.scenarioId, {
      status: 'archived',
    });
    expect(nowArchived.data.status).toBe('archived');
  });

  it('copies a scenario at its frozen version into a new base', async () => {
    const document = buildDemoDocument();
    const units = measureByCode(document, 'UNITS');
    const [first, second] = document.cubes[0]!.intersections.ids as [string, string];
    const h = await changeHarness(
      [
        [units.id, first, 3],
        [units.id, second, 2],
      ],
      document,
    );
    const copied = await h.service.copyScenario(ACTOR, h.scenarioId, {
      code: 'COPY',
      name: 'Copy',
    });
    expect(copied).toMatchObject({
      modelVersion: 2,
      data: { copiedValues: 5, scenario: { code: 'COPY', isDefault: false } },
    });
    const copyId = copied.data.scenario.id;
    expect((await h.log.modelHead()).change).toEqual({
      user: ACTOR,
      entity: 'scenario',
      entityId: copyId,
      action: 'copy',
      summary: {
        code: 'COPY',
        name: 'Copy',
        sourceId: h.scenarioId,
        sourceCode: 'BASE',
        copiedValues: 5,
        copiedHolds: 0,
      },
    });
    const counts = await countsAt(h.log, h.blobs, cellCountSource, copyId, 1);
    expect(counts.totals().get(units.id)).toBe(5);

    const copy = new ScenarioReplica(copyId, h.log, h.blobs, documentCellMachine);
    await copy.commit({
      epoch: 2,
      plan: editCells([{ measureId: units.id, intersectionId: first, week: 'w9', value: 1 }]),
    });
    const source = await countsAt(h.log, h.blobs, cellCountSource, h.scenarioId, 3);
    expect(source.totals().get(units.id)).toBe(5);
  });

  it('answers 404 for an unknown source and 409 for a taken code', async () => {
    const h = await changeHarness();
    const missing = await failure(h.service.copyScenario(ACTOR, '9999', { code: 'X', name: 'X' }));
    expect(missing.statusCode).toBe(404);
    const taken = await failure(
      h.service.copyScenario(ACTOR, h.scenarioId, { code: 'BASE', name: 'Again' }),
    );
    expect(taken.statusCode).toBe(409);
    expect(taken.code).toBe('duplicate');
    expect(h.log.scenarioIds()).toEqual([h.scenarioId]);
  });
});
