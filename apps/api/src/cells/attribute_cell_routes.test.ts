import type {
  AttributeCellDetail,
  AttributeCellQueryResult,
  AttributeHistoryResult,
  AttributeWorksheet,
  CellEditResult,
  HoldResult,
  PathStep,
} from '@demandpro/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeChangeSummary } from '../attribute_history/change_summary';
import { historyFixture, type HistoryFixture } from '../attribute_history/test_support';
import { decodeDelta } from '../cube';
import { ENTRY_FORMAT_POLICY, openBody, DELTA_SUMMARY_FORMAT } from '../event_log/stored_format';
import type { AttributeModelDocument } from '../model_document/attribute_document';
import { attributeHarness, step, type AttributeHarness } from './attribute_test_support';
import { isPathRequest } from './cell_routes';

/**
 * #242 acceptance through the HTTP API: the cell endpoints on row paths over the scenario
 * replica of an attribute-format head model, and the history they write (D28 to D30).
 */

const FAMILY_FIRST = '901';
const VENDOR_FIRST = '902';

interface Model {
  readonly f: HistoryFixture;
  readonly document: AttributeModelDocument;
  readonly unitsId: string;
  readonly forecastId: string;
  readonly turin: PathStep;
  readonly milan: PathStep;
  readonly altos: PathStep;
  readonly dell: PathStep;
  readonly altosItems: readonly string[];
  readonly dellItems: readonly string[];
  /** The first month and its weeks `[lo, hi)`. */
  readonly monthId: string;
  readonly monthWeeks: readonly [number, number];
}

/**
 * The #231 fixture (20 server types, Turin and Milan, four Altos ones) with two worksheets on
 * the same attributes in opposite nesting orders, and `closedWeeks` leading weeks closed.
 */
function model(closedWeeks = 0): Model {
  const f = historyFixture();
  const { document } = f;
  const unitsId = document.measures.find((measure) => measure.code === 'UNITS')?.id as string;
  const forecastId = document.measures.find((measure) => measure.code === 'FORECAST')?.id as string;
  const rowsOf = (attributes: readonly string[]): AttributeWorksheet['rows'] =>
    attributes.map((attributeId) => ({ dimensionId: f.product.id, attributeId }));
  const worksheet = (id: string, attributes: readonly string[]): AttributeWorksheet => ({
    id,
    name: `Worksheet ${id}`,
    rows: rowsOf(attributes),
    measureIds: [unitsId, forecastId],
    horizon: { startPeriodId: f.yearId, endPeriodId: f.yearId },
    defaultView: { rowDepth: 1, timeDepth: 1 },
    hideNonDimensionedMeasures: false,
  });
  const main = f.product.mainItem.attributeId;
  document.worksheets = [
    worksheet(FAMILY_FIRST, [f.family.attributeId, f.vendor.attributeId, main]),
    worksheet(VENDOR_FIRST, [f.vendor.attributeId, f.family.attributeId, main]),
  ];
  const time = document.dimensions.find((dimension) => dimension.kind === 'time');
  if (time?.kind !== 'time') {
    throw new Error('the fixture has no time dimension');
  }
  const weekIds = new Set(f.structure.weekIds.slice(0, closedWeeks));
  time.members.ids.forEach((id, at) => {
    if (weekIds.has(id)) {
      time.members.statuses[at] = 'closed';
    }
  });
  const monthAt = time.members.levels.indexOf('month');
  const monthId = time.members.ids[monthAt] as string;
  return {
    f,
    document,
    unitsId,
    forecastId,
    turin: step(f.family.attributeId, f.family.turin),
    milan: step(f.family.attributeId, f.family.milan),
    altos: step(f.vendor.attributeId, f.vendor.altos),
    dell: step(f.vendor.attributeId, f.vendor.dell),
    altosItems: f.turinItems.slice(0, 4),
    dellItems: f.product.mainItems.ids.filter((id) => !f.turinItems.slice(0, 4).includes(id)),
    monthId,
    monthWeeks: f.structure.periodWeeks.get(monthId) as readonly [number, number],
  };
}

let harness: AttributeHarness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function start(
  m: Model,
  options: Parameters<typeof attributeHarness>[1] = {},
): Promise<AttributeHarness> {
  harness = await attributeHarness(m.document, options);
  return harness;
}

async function query(
  h: AttributeHarness,
  worksheetId: string,
  paths: readonly PathStep[][],
  measureIds: readonly string[],
  periodIds: readonly string[],
): Promise<{ status: number; body: AttributeCellQueryResult }> {
  const response = await h.app.inject({
    method: 'POST',
    url: '/api/cells/query',
    payload: {
      scenarioId: h.scenarioId,
      worksheetId,
      rows: paths.map((path) => ({ path })),
      measureIds,
      periodIds,
    },
  });
  return { status: response.statusCode, body: response.json() as AttributeCellQueryResult };
}

async function patch(
  h: AttributeHarness,
  body: Record<string, unknown>,
): Promise<{ status: number; body: CellEditResult & { error?: { code: string } } }> {
  const response = await h.app.inject({
    method: 'PATCH',
    url: '/api/cells',
    payload: { scenarioId: h.scenarioId, worksheetId: FAMILY_FIRST, ...body },
  });
  return { status: response.statusCode, body: response.json() as CellEditResult };
}

async function hold(
  h: AttributeHarness,
  cells: readonly { path: PathStep[]; measureId: string; periodId: string }[],
  held: boolean,
): Promise<{ status: number; body: HoldResult }> {
  const response = await h.app.inject({
    method: 'POST',
    url: '/api/holds',
    payload: { scenarioId: h.scenarioId, worksheetId: FAMILY_FIRST, cells, held },
  });
  return { status: response.statusCode, body: response.json() as HoldResult };
}

async function history(
  h: AttributeHarness,
  m: Model,
  path: readonly PathStep[],
  periodId: string,
): Promise<AttributeHistoryResult> {
  const search = new URLSearchParams({
    scenarioId: h.scenarioId,
    measureId: m.forecastId,
    periodId,
    path: JSON.stringify(path),
  });
  const response = await h.app.inject({
    method: 'GET',
    url: `/api/cells/history?${search.toString()}`,
  });
  expect(response.statusCode).toBe(200);
  return response.json() as AttributeHistoryResult;
}

/** Units of 10 + row on every cell, so a forecast spreads in proportion to them. */
function seededUnits(m: Model): Map<string, Map<string, Float64Array>> {
  const { structure } = m.f;
  const units = new Float64Array(structure.rowCount * structure.weekCount);
  for (let row = 0; row < structure.rowCount; row += 1) {
    units.fill(10 + row, row * structure.weekCount, (row + 1) * structure.weekCount);
  }
  const empty = (): Float64Array =>
    new Float64Array(structure.rowCount * structure.weekCount).fill(Number.NaN);
  const columns = new Map<string, Float64Array>();
  for (const measure of m.document.measures.filter((x) => x.cubeId === structure.cubeId)) {
    columns.set(measure.id, measure.id === m.unitsId ? units : empty());
  }
  return new Map([[structure.cubeId, columns]]);
}

describe('the cell routes on row paths over the scenario replica (#242)', () => {
  it('gives the same cell for Family › Vendor and Vendor › Family', async () => {
    const m = model();
    const h = await start(m);
    const edit = await patch(h, {
      edits: [
        {
          path: [m.turin, m.altos],
          measureId: m.forecastId,
          periodId: m.f.firstWeek,
          value: 400,
          expectedValue: null,
          reasonCode: 'TEST',
        },
      ],
    });
    expect(edit.status).toBe(200);
    expect(edit.body).toMatchObject({
      versions: { model: 1, scenario: 2 },
      applied: [{ index: 0, method: 'equal', leafCount: 4, heldCount: 0, resultingValue: 400 }],
      rejected: [],
    });

    const familyFirst = await query(
      h,
      FAMILY_FIRST,
      [[m.turin, m.altos], [m.turin]],
      [m.forecastId],
      [m.f.firstWeek],
    );
    const vendorFirst = await query(
      h,
      VENDOR_FIRST,
      [[m.altos, m.turin], [m.altos]],
      [m.forecastId],
      [m.f.firstWeek],
    );
    expect(familyFirst.status).toBe(200);
    expect(vendorFirst.status).toBe(200);
    expect(familyFirst.body.values).toEqual([[[400]], [[400]]]);
    expect(vendorFirst.body.values).toEqual(familyFirst.body.values);
    // Every Altos leaf is overridden; only some Turin ones are.
    expect(familyFirst.body.cellFlags).toEqual([[[3]], [[1]]]);
    expect(vendorFirst.body.cellFlags).toEqual([[[3]], [[3]]]);
    expect(familyFirst.body.meta[0]).toEqual([{ editable: true }]);
    expect(familyFirst.body.versions).toEqual({ model: 1, scenario: 2 });

    const items = await query(
      h,
      FAMILY_FIRST,
      m.altosItems.map((id) => [m.f.mainItem(id)]),
      [m.forecastId],
      [m.f.firstWeek],
    );
    expect(items.body.values).toEqual(m.altosItems.map(() => [[100]]));
  });

  it('spreads an edit on Vendor = Altos to Altos main items only, past holds and closed weeks, audited with its previous values', async () => {
    const m = model(1);
    const h = await start(m, { values: seededUnits(m) });
    const [lo, hi] = m.monthWeeks;
    expect(lo).toBe(0);
    const [heldItem] = m.altosItems as [string];
    const heldWeek = m.f.structure.weekIds[1] as string;

    const held = await hold(
      h,
      [{ path: [m.f.mainItem(heldItem)], measureId: m.forecastId, periodId: heldWeek }],
      true,
    );
    expect(held.status).toBe(200);
    expect(held.body).toEqual({
      versions: { model: 1, scenario: 2 },
      results: [{ index: 0, leafCount: 1 }],
    });

    const before = await query(h, FAMILY_FIRST, [[m.altos]], [m.forecastId], [m.monthId]);
    const weeks = hi - lo;
    const baseline = m.altosItems.reduce((sum, id) => sum + (10 + m.f.rowOf(id)) * weeks, 0);
    expect(before.body.values).toEqual([[[baseline]]]);
    expect(before.body.cellFlags).toEqual([[[4]]]);

    const target = baseline + 1000;
    const edit = await patch(h, {
      edits: [
        {
          path: [m.altos],
          measureId: m.forecastId,
          periodId: m.monthId,
          value: target,
          expectedValue: baseline,
          reasonCode: 'TEST',
          note: 'Altos launch',
        },
      ],
    });
    expect(edit.status).toBe(200);
    expect(edit.body.rejected).toEqual([]);
    expect(edit.body.applied).toEqual([
      {
        index: 0,
        method: 'proportional',
        leafCount: 4 * weeks,
        heldCount: 1,
        resultingValue: target,
      },
    ]);

    const weekIds = m.f.structure.weekIds.slice(lo, hi);
    const perItem = await query(
      h,
      FAMILY_FIRST,
      m.f.product.mainItems.ids.map((id) => [m.f.mainItem(id)]),
      [m.forecastId],
      weekIds,
    );
    m.f.product.mainItems.ids.forEach((id, at) => {
      const seeded = 10 + m.f.rowOf(id);
      const values = perItem.body.values[at]?.[0] as (number | null)[];
      // Closed week 0 keeps its value everywhere.
      expect(values[0]).toBe(seeded);
      if (!m.altosItems.includes(id)) {
        expect(values).toEqual(weekIds.map(() => seeded));
        return;
      }
      values.slice(1).forEach((value, offset) => {
        if (id === heldItem && offset === 0) {
          expect(value).toBe(seeded);
        } else {
          expect(value).toBeGreaterThan(seeded);
        }
      });
    });
    const after = await query(h, VENDOR_FIRST, [[m.altos], [m.dell]], [m.forecastId], [m.monthId]);
    expect(after.body.values[0]).toEqual([[target]]);
    // Some leaves overridden (1) and one held (4).
    expect(after.body.cellFlags[0]).toEqual([[5]]);
    expect(after.body.cellFlags[1]).toEqual([[0]]);
    expect(after.body.lockedPeriods).toEqual([]);

    // The delta is sealed in format 2 and carries the change summary, with previous values.
    const entry = (await h.log.range(h.scenarioId, 3, 3))[0];
    expect(entry?.kind).toBe('delta');
    const opened = openBody('delta', entry?.payload as Uint8Array, ENTRY_FORMAT_POLICY);
    expect(opened.format).toBe(DELTA_SUMMARY_FORMAT);
    const delta = decodeDelta(opened.body);
    expect(delta.audit).toHaveLength(1);
    expect(delta.audit[0]?.scope).toEqual({
      path: [m.altos],
      periodId: m.monthId,
    });
    const summary = decodeChangeSummary(delta.summaries?.[0] as Uint8Array);
    expect(summary.previous).toHaveLength(4 * (weeks - 1) - 1);
    summary.tuples.forEach((tuple) => {
      expect(m.altosItems).toContain(tuple[m.f.structure.dimensionIds.indexOf(m.f.product.id)]);
    });
    for (let at = 0; at < summary.previous.length; at += 1) {
      const tuple = summary.tuples[summary.tupleIndex[at] as number] as readonly string[];
      const item = tuple[m.f.structure.dimensionIds.indexOf(m.f.product.id)] as string;
      expect(summary.previous[at]).toBe(10 + m.f.rowOf(item));
    }

    await h.project();
    const trail = await history(h, m, [m.altos], m.monthId);
    expect(trail.entries[0]).toMatchObject({
      user: 'planner@example.test',
      method: 'proportional',
      oldAggregate: baseline,
      newAggregate: target,
      reasonCode: 'TEST',
      reasonName: 'Test reason',
      note: 'Altos launch',
      sameCell: true,
      share: { change: 1000 },
    });
    expect(trail.entries[1]).toMatchObject({ method: 'hold', sameCell: false });
    expect(trail.entries[1]?.share).toBeUndefined();
  });

  it('shows 100 typed on Family = Turin in the Vendor = Altos history as +40 to this row', async () => {
    const m = model();
    const h = await start(m);
    const edit = await patch(h, {
      edits: [
        {
          path: [m.turin],
          measureId: m.forecastId,
          periodId: m.f.firstWeek,
          value: 100,
          expectedValue: null,
          reasonCode: 'TEST',
        },
      ],
    });
    expect(edit.body.applied).toHaveLength(1);
    await h.project();
    const trail = await history(h, m, [m.altos], m.f.firstWeek);
    expect(trail.entries).toHaveLength(1);
    expect(trail.entries[0]).toMatchObject({
      method: 'equal',
      oldAggregate: null,
      newAggregate: 100,
      leafCount: 10,
      sameCell: false,
      share: { change: 40, changedCells: 4 },
    });
    expect(trail.entries[0]?.scope.path).toEqual([
      expect.objectContaining({ attributeId: m.turin.attributeId, valueId: m.turin.valueId }),
    ]);
    expect((await history(h, m, [m.milan], m.f.firstWeek)).entries).toEqual([]);
  });

  it('answers a path off the worksheet or the model with 400 invalid_path and changes nothing', async () => {
    const m = model();
    const h = await start(m);
    const location = m.document.dimensions.find(
      (dimension) => dimension.kind === 'standard' && dimension.id !== m.f.product.id,
    );
    if (location?.kind !== 'standard') {
      throw new Error('the fixture has no location dimension');
    }
    const offWorksheet = step(location.mainItem.attributeId, location.mainItems.ids[0] as string);
    const unknownValue = step(m.f.family.attributeId, 'no-such-family');
    for (const path of [[offWorksheet], [unknownValue], [m.turin, m.turin]]) {
      const edit = await patch(h, {
        edits: [
          {
            path: [m.altos],
            measureId: m.forecastId,
            periodId: m.f.firstWeek,
            value: 1,
            expectedValue: null,
            reasonCode: 'TEST',
          },
          {
            path,
            measureId: m.forecastId,
            periodId: m.f.firstWeek,
            value: 1,
            expectedValue: null,
          },
        ],
      });
      expect(edit.status).toBe(400);
      expect(edit.body.error?.code).toBe('invalid_path');
      const answer = await query(h, FAMILY_FIRST, [path], [m.forecastId], [m.f.firstWeek]);
      expect(answer.status).toBe(400);
    }
    const untouched = await query(h, FAMILY_FIRST, [[m.altos]], [m.forecastId], [m.f.firstWeek]);
    expect(untouched.body).toMatchObject({ values: [[[null]]], versions: { scenario: 1 } });
  });

  it('answers unknown worksheets, measures and periods', async () => {
    const m = model();
    const h = await start(m);
    const missingWorksheet = await query(h, '999', [[m.altos]], [m.forecastId], [m.f.firstWeek]);
    expect(missingWorksheet.status).toBe(404);
    const priceId = m.document.measures.find((measure) => measure.code === 'PRICE')?.id as string;
    const offMeasure = await query(h, FAMILY_FIRST, [[m.altos]], [priceId], [m.f.firstWeek]);
    expect(offMeasure.status).toBe(400);
    const badPeriod = await query(h, FAMILY_FIRST, [[m.altos]], [m.forecastId], ['999']);
    expect(badPeriod.status).toBe(400);
    const badScenario = await h.app.inject({
      method: 'POST',
      url: '/api/cells/query',
      payload: {
        scenarioId: 'x',
        worksheetId: FAMILY_FIRST,
        rows: [],
        measureIds: [],
        periodIds: [],
      },
    });
    expect(badScenario.statusCode).toBe(404);
    const readOnly = await hold(
      h,
      [{ path: [m.altos], measureId: m.unitsId, periodId: m.f.firstWeek }],
      true,
    );
    expect(readOnly.status).toBe(400);
  });

  it('runs a batch in order and keeps a rejected edit out of the ones after it', async () => {
    const m = model();
    const h = await start(m);
    const edit = await patch(h, {
      edits: [
        // No reason on a cell without a value (D22): rejected after it was spread.
        {
          path: [m.turin],
          measureId: m.forecastId,
          periodId: m.f.firstWeek,
          value: 100,
          expectedValue: null,
        },
        {
          path: [m.milan],
          measureId: m.forecastId,
          periodId: m.f.firstWeek,
          value: 50,
          expectedValue: null,
          reasonCode: 'TEST',
        },
        // Sees the Milan edit, and not the rejected Turin one.
        {
          path: [],
          measureId: m.forecastId,
          periodId: m.f.firstWeek,
          value: 60,
          expectedValue: 50,
          reasonCode: 'TEST',
        },
      ],
    });
    expect(edit.status).toBe(200);
    expect(edit.body.rejected).toEqual([
      { index: 0, reason: 'reason_required', message: expect.any(String) },
    ]);
    expect(edit.body.applied.map((applied) => applied.index)).toEqual([1, 2]);
    const answer = await query(
      h,
      FAMILY_FIRST,
      [[m.turin], [m.milan], []],
      [m.forecastId],
      [m.f.firstWeek],
    );
    expect(answer.body.values).toEqual([[[null]], [[60]], [[60]]]);
  });

  it('answers a dry run without committing and leaves the replica as it was', async () => {
    const m = model();
    const h = await start(m);
    const dry = await patch(h, {
      dryRun: true,
      edits: [
        {
          path: [m.altos],
          measureId: m.forecastId,
          periodId: m.f.firstWeek,
          value: 8,
          expectedValue: null,
          reasonCode: 'TEST',
        },
      ],
    });
    expect(dry.body).toMatchObject({ versions: { scenario: 1 }, applied: [{ resultingValue: 8 }] });
    const answer = await query(h, FAMILY_FIRST, [[m.altos]], [m.forecastId], [m.f.firstWeek]);
    expect(answer.body).toMatchObject({
      values: [[[null]]],
      cellFlags: [[[0]]],
      versions: { scenario: 1 },
    });
    expect(await h.log.tail(h.scenarioId)).toMatchObject({ version: 1 });
  });

  it('clears overrides back to the baseline and releases holds', async () => {
    const m = model();
    const h = await start(m, { values: seededUnits(m) });
    const cell = { path: [m.altos], measureId: m.forecastId, periodId: m.f.firstWeek };
    const baseline = m.altosItems.reduce((sum, id) => sum + 10 + m.f.rowOf(id), 0);
    await patch(h, {
      edits: [{ ...cell, value: baseline * 2, expectedValue: baseline, reasonCode: 'TEST' }],
    });
    expect(
      (await query(h, FAMILY_FIRST, [[m.altos]], [m.forecastId], [m.f.firstWeek])).body,
    ).toMatchObject({
      values: [[[baseline * 2]]],
      cellFlags: [[[3]]],
    });

    const holding = await hold(h, [cell], true);
    expect(holding.body.results).toEqual([{ index: 0, leafCount: 4 }]);
    expect(
      (await query(h, FAMILY_FIRST, [[m.altos]], [m.forecastId], [m.f.firstWeek])).body.cellFlags,
    ).toEqual([[[15]]]);
    const releasing = await hold(h, [cell], false);
    expect(releasing.body.versions.scenario).toBe(4);

    const clear = await patch(h, {
      edits: [{ ...cell, value: null, expectedValue: baseline * 2, clear: true }],
    });
    expect(clear.body.applied).toEqual([
      { index: 0, method: 'clear', leafCount: 4, heldCount: 0, resultingValue: baseline },
    ]);
    expect(
      (await query(h, FAMILY_FIRST, [[m.altos]], [m.forecastId], [m.f.firstWeek])).body,
    ).toMatchObject({
      values: [[[baseline]]],
      cellFlags: [[[0]]],
      versions: { scenario: 5 },
    });

    // A replica that starts cold from the log sees the same state.
    const cold = await attributeHarness(m.document, { values: seededUnits(m) });
    try {
      for (const entry of await h.log.range(h.scenarioId, 2, 5)) {
        await cold.log.append(entry);
      }
      const replayed = await query(
        cold,
        FAMILY_FIRST,
        [[m.altos]],
        [m.forecastId],
        [m.f.firstWeek],
      );
      expect(replayed.body).toMatchObject({ values: [[[baseline]]], cellFlags: [[[0]]] });
    } finally {
      await cold.close();
    }
  });
});

describe('isPathRequest', () => {
  it('tells row-path bodies from member ones', () => {
    expect(isPathRequest({ rows: [{ path: [] }] }, 'rows')).toBe(true);
    expect(isPathRequest({ rows: [{ members: {} }], slicers: {} }, 'rows')).toBe(false);
    expect(isPathRequest({ rows: [], measureIds: [] }, 'rows')).toBe(true);
    expect(isPathRequest({ rows: [], slicers: {} }, 'rows')).toBe(false);
    expect(isPathRequest({ edits: [{ path: [] }] }, 'edits')).toBe(true);
    expect(isPathRequest({ edits: [] }, 'edits')).toBe(false);
    expect(isPathRequest({ cells: [{ members: {} }] }, 'cells')).toBe(false);
    expect(isPathRequest(null, 'cells')).toBe(false);
    expect(isPathRequest({ cells: 'x' }, 'cells')).toBe(false);
  });
});

describe('GET /cells/detail (#278)', () => {
  async function detail(
    h: AttributeHarness,
    m: Model,
    path: readonly PathStep[],
    periodId: string,
    measureId = m.forecastId,
  ): Promise<{ status: number; body: AttributeCellDetail }> {
    const search = new URLSearchParams({
      scenarioId: h.scenarioId,
      worksheetId: FAMILY_FIRST,
      measureId,
      periodId,
      path: JSON.stringify(path),
    });
    const response = await h.app.inject({
      method: 'GET',
      url: `/api/cells/detail?${search.toString()}`,
    });
    return { status: response.statusCode, body: response.json() as AttributeCellDetail };
  }

  it('says baseline, user, date and reason for an overridden leaf', async () => {
    const m = model();
    const h = await start(m, { values: seededUnits(m) });
    const item = m.altosItems[0] as string;
    const path = [m.f.mainItem(item)];
    const baseline = 10 + m.f.rowOf(item);
    await patch(h, {
      edits: [
        {
          path,
          measureId: m.forecastId,
          periodId: m.f.firstWeek,
          value: baseline + 5,
          expectedValue: baseline,
          reasonCode: 'TEST',
        },
      ],
    });
    await h.project();
    const answer = await detail(h, m, path, m.f.firstWeek);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      leafCount: 1,
      overriddenCount: 1,
      heldCount: 0,
      value: baseline + 5,
      baseline,
      override: { user: 'planner@example.test', reasonName: 'Test reason' },
    });
    expect(answer.body.override?.at).toEqual(expect.any(String));
    expect(answer.body.hold).toBeUndefined();
  });

  it('counts the overridden and held leaves of a partly marked aggregate', async () => {
    const m = model();
    const h = await start(m, { values: seededUnits(m) });
    const item = m.altosItems[0] as string;
    const path = [m.f.mainItem(item)];
    const baseline = 10 + m.f.rowOf(item);
    await patch(h, {
      edits: [
        {
          path,
          measureId: m.forecastId,
          periodId: m.f.firstWeek,
          value: baseline + 5,
          expectedValue: baseline,
          reasonCode: 'TEST',
        },
      ],
    });
    await hold(h, [{ path, measureId: m.forecastId, periodId: m.f.firstWeek }], true);
    await h.project();
    const answer = await detail(h, m, [m.altos], m.f.firstWeek);
    expect(answer.body).toMatchObject({
      leafCount: 4,
      overriddenCount: 1,
      heldCount: 1,
      hold: { user: 'planner@example.test' },
    });
    expect(answer.body.hold?.reasonName).toBeUndefined();
  });

  it('reads no history for a cell without markers and has no baseline', async () => {
    const m = model();
    const h = await start(m, { values: seededUnits(m) });
    const answer = await detail(h, m, [m.altos], m.f.firstWeek);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      leafCount: 4,
      overriddenCount: 0,
      heldCount: 0,
      value: expect.any(Number),
    });
  });

  it('refuses a measure outside the worksheet, a bad path and an unknown scenario', async () => {
    const m = model();
    const h = await start(m);
    expect((await detail(h, m, [m.altos], m.f.firstWeek, '999')).status).toBe(404);
    const bad = await h.app.inject({
      method: 'GET',
      url: `/api/cells/detail?scenarioId=${h.scenarioId}&worksheetId=${FAMILY_FIRST}&measureId=${m.forecastId}&periodId=${m.f.firstWeek}&path=nope`,
    });
    expect(bad.statusCode).toBe(400);
    const missing = await h.app.inject({
      method: 'GET',
      url: `/api/cells/detail?scenarioId=abc&worksheetId=${FAMILY_FIRST}&measureId=${m.forecastId}&periodId=${m.f.firstWeek}`,
    });
    expect(missing.statusCode).toBe(404);
  });
});
