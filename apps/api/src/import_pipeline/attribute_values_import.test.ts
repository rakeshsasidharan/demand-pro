import type { AttributeCellQueryResult, AttributeWorksheet, PathStep } from '@demandpro/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { historyFixture, type HistoryFixture } from '../attribute_history/test_support';
import { attributeHarness, step, type AttributeHarness } from '../cells/attribute_test_support';
import { ImportError } from '../import/report';
import type {
  StandardAttributeDimension,
  TimeAttributeDimension,
} from '../model_document/attribute_document';
import { HeadDocuments } from '../model_document/loaded_model';
import { ScenarioCubesMachine } from '../cube';
import { ImportPipeline, type PipelineModels } from './import_pipeline';
import { nextJobId } from './test_support';
import { textValuesSource } from './values_source';
import { attributeValuesTarget } from './values_target';

/**
 * #249: values and holds files import into a model in the attribute format. The key columns
 * name main items by code (D27), the week columns name weeks of the time dimension, and what
 * lands shows through `POST /cells/query` on row paths.
 */

const WORKSHEET = '901';

interface Setup {
  readonly f: HistoryFixture;
  readonly forecastId: string;
  readonly cubeCode: string;
  readonly location: StandardAttributeDimension;
  readonly time: TimeAttributeDimension;
  readonly turin: PathStep;
  readonly altos: PathStep;
}

function setup(): Setup {
  const f = historyFixture();
  const { document } = f;
  const forecastId = document.measures.find((measure) => measure.code === 'FORECAST')?.id as string;
  const cube = document.cubes[0];
  const time = document.dimensions.find(
    (dimension): dimension is TimeAttributeDimension => dimension.kind === 'time',
  );
  const location = document.dimensions.find(
    (dimension): dimension is StandardAttributeDimension =>
      dimension.kind === 'standard' && dimension.code === 'LOCATION',
  );
  if (cube === undefined || time === undefined || location === undefined) {
    throw new Error('the fixture needs a cube, a time and a location dimension');
  }
  const worksheet: AttributeWorksheet = {
    id: WORKSHEET,
    name: 'Family then vendor',
    rows: [f.family.attributeId, f.vendor.attributeId, f.product.mainItem.attributeId].map(
      (attributeId) => ({ dimensionId: f.product.id, attributeId }),
    ),
    measureIds: [forecastId],
    horizon: { startPeriodId: f.yearId, endPeriodId: f.yearId },
    defaultView: { rowDepth: 1, timeDepth: 1 },
    hideNonDimensionedMeasures: false,
  };
  document.worksheets = [worksheet];
  return {
    f,
    forecastId,
    cubeCode: cube.code,
    location,
    time,
    turin: step(f.family.attributeId, f.family.turin),
    altos: step(f.vendor.attributeId, f.vendor.altos),
  };
}

function codeOf(time: TimeAttributeDimension, id: string): string {
  return time.members.codes[time.members.ids.indexOf(id)] as string;
}

function itemCode(f: HistoryFixture, id: string): string {
  return f.product.mainItems.codes[f.product.mainItems.ids.indexOf(id)] as string;
}

/** The tree model is never read on an attribute head: any use of it fails the test. */
const noTreeModel: PipelineModels = {
  current: () => Promise.reject(new Error('the tree model was read')),
  apply: () => Promise.reject(new Error('the tree model was changed')),
};

let harness: AttributeHarness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function start(s: Setup): Promise<{ h: AttributeHarness; pipeline: ImportPipeline }> {
  harness = await attributeHarness(s.f.document);
  const pipeline = new ImportPipeline({
    models: noTreeModel,
    scenarios: harness.registry,
    machine: new ScenarioCubesMachine(),
    documents: new HeadDocuments(harness.log, harness.blobs),
  });
  return { h: harness, pipeline };
}

/** A values file over the first two weeks of the cube, one line per (main item, values). */
function valuesFile(s: Setup, lines: readonly (readonly [string, string, string])[]): string {
  const { f, time, location } = s;
  const weeks = f.structure.weekIds.slice(0, 2).map((id) => codeOf(time, id));
  const scenario = f.document.scenarios[0]?.code as string;
  const header = ['scenario_code', 'measure_code', 'PRODUCT', 'LOCATION', ...weeks].join(',');
  const site = location.mainItems.codes[0] as string;
  const body = lines.map(([item, first, second]) =>
    [scenario, 'FORECAST', item, site, first, second].join(','),
  );
  return [header, ...body].join('\n') + '\n';
}

async function query(
  h: AttributeHarness,
  s: Setup,
  paths: readonly PathStep[][],
  periodIds: readonly string[],
): Promise<AttributeCellQueryResult> {
  const response = await h.app.inject({
    method: 'POST',
    url: '/api/cells/query',
    payload: {
      scenarioId: h.scenarioId,
      worksheetId: WORKSHEET,
      rows: paths.map((path) => ({ path })),
      measureIds: [s.forecastId],
      periodIds,
    },
  });
  expect(response.statusCode).toBe(200);
  return response.json() as AttributeCellQueryResult;
}

describe('the values target of an attribute-format cube (#249)', () => {
  it('names the cube by main item codes and weeks by time codes', () => {
    const s = setup();
    const { f, time, location } = s;
    const target = attributeValuesTarget(f.document, s.cubeCode);
    expect(target.cubeId).toBe(f.structure.cubeId);
    expect(target.itemNoun).toBe('main item');
    expect(target.dimensionCodes).toEqual(['PRODUCT', 'LOCATION']);
    expect(target.rowCount).toBe(f.structure.rowCount);
    expect(target.weekCount).toBe(f.structure.weekCount);
    expect(target.measures.map((measure) => measure.code)).toContain('FORECAST');

    const third = f.structure.weekIds[2] as string;
    expect(target.week(codeOf(time, third))).toEqual({ kind: 'week', week: 2, closed: false });
    expect(target.week(codeOf(time, f.yearId))).toEqual({ kind: 'not_week' });
    expect(target.week('Y1999-W01')).toEqual({ kind: 'unknown' });

    const item = f.turinItems[1] as string;
    expect(target.itemId(0, itemCode(f, item))).toBe(item);
    expect(target.itemId(0, 'NO-SUCH-ITEM')).toBeUndefined();
    const site = location.mainItems.ids[0] as string;
    expect(target.rowOf([item, site])).toBe(f.rowOf(item));
    expect(target.rowOf([site, item])).toBeUndefined();
  });

  it('marks the weeks of closed periods as closed', () => {
    const s = setup();
    const first = s.f.structure.weekIds[0] as string;
    s.time.members.statuses[s.time.members.ids.indexOf(first)] = 'closed';
    const target = attributeValuesTarget(s.f.document, s.cubeCode);
    expect(target.week(codeOf(s.time, first))).toEqual({ kind: 'week', week: 0, closed: true });
  });

  it('refuses a cube the model does not have', () => {
    const s = setup();
    expect(() => attributeValuesTarget(s.f.document, 'NOPE')).toThrow(ImportError);
    expect(() => attributeValuesTarget(s.f.document, 'NOPE')).toThrow('unknown cube "NOPE"');
  });
});

describe('values and holds imports on an attribute-format head (#249)', () => {
  it('imports values by main item code and shows them on row paths', async () => {
    const s = setup();
    const { h, pipeline } = await start(s);
    const altos = s.f.turinItems.slice(0, 4);
    const text = valuesFile(
      s,
      altos.map((id, at) => [itemCode(s.f, id), String(at + 1), String(10 * (at + 1))] as const),
    );
    const report = await pipeline.importValues(s.cubeCode, textValuesSource('values.csv', text), {
      jobId: nextJobId(),
    });
    expect(report.issues).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.stats).toMatchObject({ rows: 4, cellsInFile: 8, cellsCreated: 8 });
    expect(report.scenarioOutcomes).toEqual([
      {
        scenario: s.f.document.scenarios[0]?.code,
        status: 'committed',
        version: expect.any(Number) as number,
      },
    ]);

    const [firstWeek, secondWeek] = s.f.structure.weekIds as [string, string];
    const result = await query(
      h,
      s,
      [[s.turin, s.altos], [s.turin, s.altos, s.f.mainItem(altos[2] as string)], [s.turin]],
      [firstWeek, secondWeek],
    );
    expect(result.values[0]?.[0]).toEqual([1 + 2 + 3 + 4, 10 + 20 + 30 + 40]);
    expect(result.values[1]?.[0]).toEqual([3, 30]);
    expect(result.values[2]?.[0]).toEqual([10, 100]);
  });

  it('writes nothing when the same file is imported again', async () => {
    const s = setup();
    const { h, pipeline } = await start(s);
    const text = valuesFile(s, [[itemCode(s.f, s.f.turinItems[0] as string), '5', '6']]);
    await pipeline.importValues(s.cubeCode, textValuesSource('values.csv', text), {
      jobId: nextJobId(),
    });
    const before = (await h.log.tail(h.scenarioId))?.version;
    const again = await pipeline.importValues(s.cubeCode, textValuesSource('values.csv', text), {
      jobId: nextJobId(),
    });
    expect(again.stats).toMatchObject({ cellsUnchanged: 2, cellsCreated: 0, cellsUpdated: 0 });
    expect(again.scenarioOutcomes?.[0]?.status).toBe('unchanged');
    expect((await h.log.tail(h.scenarioId))?.version).toBe(before);
  });

  it('lists unknown main items and periods in the report and writes nothing', async () => {
    const s = setup();
    const { h, pipeline } = await start(s);
    const before = (await h.log.tail(h.scenarioId))?.version;
    const unknownItem = await pipeline.importValues(
      s.cubeCode,
      textValuesSource(
        'values.csv',
        valuesFile(s, [
          [itemCode(s.f, s.f.turinItems[0] as string), '1', '2'],
          ['NO-SUCH-ITEM', '3', '4'],
        ]),
      ),
      { jobId: nextJobId() },
    );
    expect(unknownItem.ok).toBe(false);
    expect(unknownItem.issues).toEqual([
      {
        file: 'values.csv',
        row: 3,
        column: 'PRODUCT',
        reason: 'unknown main item code "NO-SUCH-ITEM" in dimension "PRODUCT"',
      },
    ]);

    const scenario = s.f.document.scenarios[0]?.code as string;
    const site = s.location.mainItems.codes[0] as string;
    const item = itemCode(s.f, s.f.turinItems[0] as string);
    const unknownWeek = await pipeline.importValues(
      s.cubeCode,
      textValuesSource(
        'values.csv',
        `scenario_code,measure_code,PRODUCT,LOCATION,Y1999-W01\n${scenario},FORECAST,${item},${site},1\n`,
      ),
      { jobId: nextJobId() },
    );
    expect(unknownWeek.ok).toBe(false);
    expect(unknownWeek.issues.map((issue) => issue.reason)).toEqual([
      'unknown period "Y1999-W01": it is not in the time dimension',
    ]);
    expect((await h.log.tail(h.scenarioId))?.version).toBe(before);
  });

  it('imports holds by main item code and flags the held cells', async () => {
    const s = setup();
    const { h, pipeline } = await start(s);
    const [first, second] = s.f.turinItems as [string, string];
    const values = valuesFile(s, [
      [itemCode(s.f, first), '1', '2'],
      [itemCode(s.f, second), '3', '4'],
    ]);
    await pipeline.importValues(s.cubeCode, textValuesSource('values.csv', values), {
      jobId: nextJobId(),
    });
    const holds = valuesFile(s, [[itemCode(s.f, first), '1', '']]);
    const report = await pipeline.importHolds(s.cubeCode, textValuesSource('holds.csv', holds), {
      jobId: nextJobId(),
    });
    expect(report.issues).toEqual([]);
    expect(report.stats).toMatchObject({ cellsInFile: 1, holdsCreated: 1, holdsUnchanged: 0 });

    const [firstWeek, secondWeek] = s.f.structure.weekIds as [string, string];
    const result = await query(
      h,
      s,
      [
        [s.turin, s.altos, s.f.mainItem(first)],
        [s.turin, s.altos, s.f.mainItem(second)],
      ],
      [firstWeek, secondWeek],
    );
    expect(result.values[0]?.[0]).toEqual([1, 2]);
    // FORECAST overrides its baseline, so every imported cell is an override (bits 1 and 2);
    // bit 4: some leaf in scope is held, bit 8: every leaf is.
    expect(result.cellFlags[0]?.[0]).toEqual([1 | 2 | 4 | 8, 1 | 2]);
    expect(result.cellFlags[1]?.[0]).toEqual([1 | 2, 1 | 2]);
  });
});
