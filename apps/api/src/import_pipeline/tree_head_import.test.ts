import { describe, expect, it } from 'vitest';
import { textSource, type ImportReport } from '../import';
import { buildDemoDocument, dimensionByCode } from '../model_document/test_support';
import { nextJobId } from './test_support';
import { treeCellAt, treeImportHarness, type TreeImportHarness } from './tree_test_support';
import { textValuesSource } from './values_source';

/**
 * A head model still in the tree format (tech spec §4.6) keeps its intersections, values and
 * holds imports until an administrator converts it: the key columns name leaf members by code.
 * There is no members import any more; the members of such a model come with the model.
 */

const WEEK = 'Y2026-W02';
const HEADER = `scenario_code,measure_code,PRODUCT,LOCATION,${WEEK}`;
const FIRST = ['PRODUCT-2-0', 'LOCATION-1-0'] as const;

const lines = (...rows: string[]): string => `${rows.join('\n')}\n`;

/** The demo model with no intersections; its first week is closed. */
async function start(): Promise<TreeImportHarness> {
  const document = buildDemoDocument({ products: 12, locations: 4, intersections: false });
  const time = dimensionByCode(document, 'TIME');
  const closedRow = time.members.codes.indexOf('Y2026-W01');
  (time.members.statuses as (string | null)[])[closedRow] = 'closed';
  return treeImportHarness(document);
}

async function withIntersections(): Promise<TreeImportHarness> {
  const harness = await start();
  const report = await harness.pipeline.importIntersections(
    'DEMAND',
    textSource(
      'intersections_demand.csv',
      lines('PRODUCT,LOCATION', ...['0', '1', '2'].map((at) => `PRODUCT-2-${at},LOCATION-1-0`)),
    ),
    { jobId: nextJobId() },
  );
  expect(report.issues).toEqual([]);
  return harness;
}

const reasons = (report: ImportReport): string[] =>
  report.issues.map((issue) => `${String(issue.row)}:${issue.column ?? ''}:${issue.reason}`);

describe('the intersections import on a tree model', () => {
  it('creates the intersections of leaf members as one model change, and again changes nothing', async () => {
    const harness = await start();
    const user = 'admin@example.test';
    const file = textSource(
      'i.csv',
      lines('PRODUCT,LOCATION', 'PRODUCT-2-0,LOCATION-1-0', 'PRODUCT-2-1,LOCATION-1-0'),
    );
    const report = await harness.pipeline.importIntersections('DEMAND', file, {
      jobId: nextJobId(),
      user,
    });
    expect(report).toMatchObject({
      type: 'intersections',
      ok: true,
      stats: { rows: 2, intersectionsCreated: 2, intersectionsExisting: 0 },
    });
    const head = await harness.memory.modelHead();
    expect(head.version).toBe(2);
    expect(head.change).toMatchObject({ user, entity: 'intersection', action: 'generate' });
    expect(
      (await harness.models.current()).document.cubes.find((c) => c.code === 'DEMAND')
        ?.intersections.ids,
    ).toHaveLength(2);

    const again = await harness.pipeline.importIntersections('DEMAND', file, {
      jobId: nextJobId(),
    });
    expect(again.stats).toMatchObject({ intersectionsCreated: 0, intersectionsExisting: 2 });
    expect((await harness.memory.modelHead()).version).toBe(2);
  });

  it('accepts the columns in any order', async () => {
    const harness = await withIntersections();
    const report = await harness.pipeline.importIntersections(
      'DEMAND',
      textSource('swapped.csv', 'LOCATION,PRODUCT\nLOCATION-1-0,PRODUCT-2-0\n'),
      { jobId: nextJobId() },
    );
    expect(report).toMatchObject({
      ok: true,
      stats: { intersectionsCreated: 0, intersectionsExisting: 1 },
    });
  });

  it('rejects unknown, non-leaf and root members and duplicates, and writes nothing', async () => {
    const harness = await withIntersections();
    const before = (await harness.memory.modelHead()).version;
    const report = await harness.pipeline.importIntersections(
      'DEMAND',
      textSource(
        'intersections_demand.csv',
        lines(
          'PRODUCT,LOCATION',
          'GHOST,LOCATION-1-0',
          'PRODUCT-1-0,LOCATION-1-0',
          'PRODUCT-2-5,ALL',
          'PRODUCT-2-5,LOCATION-1-1',
          'PRODUCT-2-5,LOCATION-1-1',
        ),
      ),
      { jobId: nextJobId() },
    );
    expect(report.ok).toBe(false);
    expect(reasons(report)).toEqual([
      '2:PRODUCT:unknown member code "GHOST" in dimension "PRODUCT"',
      '3:PRODUCT:member "PRODUCT-1-0" of "PRODUCT" is not a leaf member: intersections use leaf members only',
      '4:LOCATION:"ALL" is the system root of "LOCATION" and cannot be part of an intersection',
      '6::duplicate of row 5',
    ]);
    expect((await harness.memory.modelHead()).version).toBe(before);
  });

  it('rejects a header without one column per cube dimension, and an unknown cube', async () => {
    const harness = await start();
    const wrong = await harness.pipeline.importIntersections(
      'DEMAND',
      textSource('w.csv', 'PRODUCT,REGION\nPRODUCT-2-0,LOCATION-1-0\n'),
      { jobId: nextJobId() },
    );
    expect(wrong.issues[0]?.reason).toContain(
      'expected one column per cube dimension (PRODUCT, LOCATION)',
    );
    const unknown = await harness.pipeline.importIntersections(
      'NOPE',
      textSource('i.csv', 'A\n1\n'),
      { jobId: nextJobId() },
    );
    expect(unknown).toMatchObject({
      ok: false,
      issues: [{ row: 0, reason: 'unknown cube "NOPE"' }],
    });
  });
});

describe('the values import on a tree model', () => {
  it('writes the cells of leaf members, one base per scenario, and reads them back', async () => {
    const harness = await withIntersections();
    const id = nextJobId();
    const report = await harness.pipeline.importValues(
      'DEMAND',
      textValuesSource(
        'values.csv',
        lines(
          HEADER,
          `BASE,FORECAST,${FIRST.join(',')},7`,
          'BASE,UNITS,PRODUCT-2-1,LOCATION-1-0,3',
        ),
      ),
      { jobId: id, user: 'planner@example.test' },
    );
    expect(report).toMatchObject({
      ok: true,
      stats: { rows: 2, weekColumns: 1, cellsInFile: 2, cellsCreated: 2 },
    });
    expect(report.scenarioOutcomes).toEqual([
      { scenario: 'BASE', status: 'committed', version: report.scenarioVersions?.['BASE'] },
    ]);
    const scenario = harness.document.scenarios[0]?.id as string;
    expect(await harness.memory.tail(scenario)).toMatchObject({
      kind: 'base',
      commitId: `import:${id}:BASE`,
      user: 'planner@example.test',
    });
    expect(await treeCellAt(harness, 'BASE', 'DEMAND', 'FORECAST', FIRST, WEEK)).toBe(7);
    expect(
      await treeCellAt(harness, 'BASE', 'DEMAND', 'UNITS', ['PRODUCT-2-1', 'LOCATION-1-0'], WEEK),
    ).toBe(3);
    expect(
      await treeCellAt(harness, 'BASE', 'DEMAND', 'UNITS', ['PRODUCT-2-2', 'LOCATION-1-0'], WEEK),
    ).toBeNull();
  });

  it('writes nothing when the same file is imported again', async () => {
    const harness = await withIntersections();
    const file = lines(HEADER, `BASE,FORECAST,${FIRST.join(',')},7`);
    await harness.pipeline.importValues('DEMAND', textValuesSource('v.csv', file), {
      jobId: nextJobId(),
    });
    const scenario = harness.document.scenarios[0]?.id as string;
    const tail = await harness.memory.tail(scenario);
    const again = await harness.pipeline.importValues('DEMAND', textValuesSource('v.csv', file), {
      jobId: nextJobId(),
    });
    expect(again.stats).toMatchObject({ cellsUnchanged: 1, cellsCreated: 0, cellsUpdated: 0 });
    expect(again.scenarioOutcomes).toEqual([{ scenario: 'BASE', status: 'unchanged' }]);
    expect(await harness.memory.tail(scenario)).toEqual(tail);
  });

  it('counts the cells it writes into a closed week, as late actuals', async () => {
    const harness = await withIntersections();
    const report = await harness.pipeline.importValues(
      'DEMAND',
      textValuesSource(
        'values.csv',
        lines(`${HEADER.replace(WEEK, 'Y2026-W01')}`, `BASE,FORECAST,${FIRST.join(',')},5`),
      ),
      { jobId: nextJobId() },
    );
    expect(report).toMatchObject({ ok: true, stats: { closedPeriodCellsWritten: 1 } });
    expect(await treeCellAt(harness, 'BASE', 'DEMAND', 'FORECAST', FIRST, 'Y2026-W01')).toBe(5);
  });

  it('reports unknown members, missing intersections and bad periods, and writes nothing', async () => {
    const harness = await withIntersections();
    const scenario = harness.document.scenarios[0]?.id as string;
    const tail = await harness.memory.tail(scenario);
    const members = await harness.pipeline.importValues(
      'DEMAND',
      textValuesSource('values.csv', lines(HEADER, 'BASE,FORECAST,GHOST,LOCATION-1-0,1')),
      { jobId: nextJobId() },
    );
    expect(members.ok).toBe(false);
    expect(reasons(members)).toEqual([
      '2:PRODUCT:unknown member code "GHOST" in dimension "PRODUCT"',
    ]);
    const missing = await harness.pipeline.importValues(
      'DEMAND',
      textValuesSource(
        'values.csv',
        lines(
          HEADER,
          'BASE,FORECAST,PRODUCT-2-5,LOCATION-1-3,1',
          `BASE,FORECAST,${FIRST.join(',')},1`,
          `BASE,FORECAST,${FIRST.join(',')},2`,
        ),
      ),
      { jobId: nextJobId() },
    );
    expect(reasons(missing)).toEqual([
      expect.stringMatching(
        /^2::no intersection for \(PRODUCT-2-5, LOCATION-1-3\): import the intersections first$/,
      ) as string,
      '4::duplicate of row 3',
    ]);
    const periods = await harness.pipeline.importValues(
      'DEMAND',
      textValuesSource(
        'values.csv',
        `scenario_code,measure_code,PRODUCT,LOCATION,Y2099-W01,Y2026-M01\nBASE,FORECAST,${FIRST.join(',')},1,2\n`,
      ),
      { jobId: nextJobId() },
    );
    expect(periods.issues.map((issue) => `${issue.column ?? ''}:${issue.reason}`)).toEqual([
      'Y2099-W01:unknown period "Y2099-W01": it is not in the time dimension',
      'Y2026-M01:"Y2026-M01" is not a week: values are stored per week',
    ]);
    expect(await harness.memory.tail(scenario)).toEqual(tail);
  });
});

describe('the holds import on a tree model', () => {
  it('holds the marked cells, leaves a value alone and refuses a closed week', async () => {
    const harness = await withIntersections();
    await harness.pipeline.importValues(
      'DEMAND',
      textValuesSource('v.csv', lines(HEADER, `BASE,FORECAST,${FIRST.join(',')},42`)),
      { jobId: nextJobId() },
    );
    const held = await harness.pipeline.importHolds(
      'DEMAND',
      textValuesSource('h.csv', lines(HEADER, `BASE,FORECAST,${FIRST.join(',')},1`)),
      { jobId: nextJobId() },
    );
    expect(held).toMatchObject({
      type: 'holds',
      ok: true,
      stats: { holdsCreated: 1, holdsUnchanged: 0, cellsInFile: 1 },
    });
    expect(await treeCellAt(harness, 'BASE', 'DEMAND', 'FORECAST', FIRST, WEEK)).toBe(42);
    const again = await harness.pipeline.importHolds(
      'DEMAND',
      textValuesSource('h.csv', lines(HEADER, `BASE,FORECAST,${FIRST.join(',')},1`)),
      { jobId: nextJobId() },
    );
    expect(again.scenarioOutcomes).toEqual([{ scenario: 'BASE', status: 'unchanged' }]);

    const closed = await harness.pipeline.importHolds(
      'DEMAND',
      textValuesSource(
        'h.csv',
        lines(HEADER.replace(WEEK, 'Y2026-W01'), `BASE,FORECAST,${FIRST.join(',')},1`),
      ),
      { jobId: nextJobId() },
    );
    expect(closed.ok).toBe(false);
    expect(closed.issues).toEqual([
      expect.objectContaining({ row: 2, reason: expect.stringContaining('closed') }),
    ]);
  });
});
