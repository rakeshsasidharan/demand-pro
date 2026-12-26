import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { encodeDelta } from '../cube';
import { countEffects } from '../event_log/value_counts';
import { LAMBDA_MAX_BYTES, textSource, type ImportReport } from '../import';
import {
  cellAt,
  fixtureDocument,
  fixtureText,
  importHarness,
  loadedHarness,
  nextJobId,
  type ImportHarness,
} from './test_support';
import { textValuesSource, type ValuesFileSource } from './values_source';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const HEADER = 'scenario_code,measure_code,PRODUCT,LOCATION,Y2025-W01,Y2025-W02,Y2025-W03';

function values(text: string, name = 'values.csv'): ValuesFileSource {
  return textValuesSource(name, text);
}

function lines(...rows: string[]): string {
  return `${rows.join('\n')}\n`;
}

const reasons = (report: ImportReport): string[] =>
  report.issues.map((issue) => `${String(issue.row)}:${issue.reason}`);

describe('imports of the datagen fixture on the new stores', () => {
  it('imports levels, members, intersections and values like the SQL based import', async () => {
    const harness = await importHarness(fixtureDocument());
    const members = await harness.pipeline.importMembers(
      {
        levels: textSource('levels.csv', fixtureText('levels.csv')),
        members: textSource('members.csv', fixtureText('members.csv')),
      },
      { jobId: nextJobId() },
    );
    expect(members).toMatchObject({
      ok: true,
      totalIssues: 0,
      stats: {
        levelRows: 7,
        memberRows: 320,
        levelsCreated: 7,
        membersCreated: 320,
        membersUpdated: 0,
      },
    });
    const demand = await harness.pipeline.importIntersections(
      'DEMAND',
      textSource('intersections_demand.csv', fixtureText('intersections_demand.csv')),
      { jobId: nextJobId() },
    );
    expect(demand).toMatchObject({ ok: true, stats: { rows: 1000, intersectionsCreated: 1000 } });
    const pricing = await harness.pipeline.importIntersections(
      'PRICING',
      textSource('intersections_pricing.csv', fixtureText('intersections_pricing.csv')),
      { jobId: nextJobId() },
    );
    expect(pricing).toMatchObject({ ok: true, stats: { rows: 229, intersectionsCreated: 229 } });

    const id = nextJobId();
    const report = await harness.pipeline.importValues(
      'DEMAND',
      values(fixtureText('values_demand.csv'), 'values_demand.csv'),
      { jobId: id, user: 'planner@example.com' },
    );
    expect(report.ok).toBe(true);
    expect(report.stats['rows']).toBe(4000);
    expect(report.stats['weekColumns']).toBe(105);
    expect(report.stats['cellsCreated']).toBe(report.stats['cellsInFile']);
    expect(report.stats['cellsUpdated']).toBe(0);
    expect(Object.keys(report.scenarioVersions ?? {})).toEqual(['BASELINE']);
    expect(report.scenarioOutcomes).toEqual([
      { scenario: 'BASELINE', status: 'committed', version: report.scenarioVersions?.['BASELINE'] },
    ]);
    // Late actuals into closed weeks are written like any other and counted (D13).
    expect(report.stats['closedPeriodCellsWritten']).toBeGreaterThan(0);

    const baseline = harness.document.scenarios.find((s) => s.code === 'BASELINE')?.id as string;
    const tail = await harness.memory.tail(baseline);
    expect(tail).toMatchObject({
      kind: 'base',
      commitId: `import:${id}:BASELINE`,
      user: 'planner@example.com',
      version: report.scenarioVersions?.['BASELINE'],
    });
    const prices = await harness.pipeline.importValues(
      'PRICING',
      values(fixtureText('values_pricing.csv'), 'values_pricing.csv'),
      { jobId: nextJobId() },
    );
    expect(prices.ok).toBe(true);

    // Empty cells are no data, not zero: the cells of the file that are blank stay empty.
    const text = fixtureText('values_demand.csv');
    const blanks = text
      .split('\n')
      .slice(1)
      .filter((line) => line !== '')
      .reduce(
        (total, line) =>
          total +
          line
            .split(',')
            .slice(4)
            .filter((cell) => cell === '').length,
        0,
      );
    expect(report.stats['cellsInFile']).toBe(4000 * 105 - blanks);
    const first = text.split('\n')[1] as string;
    const [, measure, product, location, ...cells] = first.split(',');
    expect(
      await cellAt(
        harness,
        'BASELINE',
        'DEMAND',
        measure as string,
        [product as string, location as string],
        'Y2025-W03',
      ),
    ).toBe(Number(cells[2]));
  });

  it('is idempotent: the same files again change nothing, not even the model version', async () => {
    const harness = await loadedHarness();
    const first = await harness.pipeline.importValues(
      'DEMAND',
      values(fixtureText('values_demand.csv'), 'values_demand.csv'),
      { jobId: nextJobId() },
    );
    const modelBefore = (await harness.memory.modelHead()).version;
    const tailBefore = await harness.memory.tail(harness.document.scenarios[0]?.id as string);
    const members = await harness.pipeline.importMembers(
      {
        levels: textSource('levels.csv', fixtureText('levels.csv')),
        members: textSource('members.csv', fixtureText('members.csv')),
      },
      { jobId: nextJobId() },
    );
    expect(members).toMatchObject({
      ok: true,
      stats: { membersCreated: 0, membersUpdated: 0, levelsCreated: 0, membersUnchanged: 320 },
    });
    const intersections = await harness.pipeline.importIntersections(
      'DEMAND',
      textSource('i.csv', fixtureText('intersections_demand.csv')),
      { jobId: nextJobId() },
    );
    expect(intersections.stats).toMatchObject({
      intersectionsCreated: 0,
      intersectionsExisting: 1000,
    });
    const again = await harness.pipeline.importValues(
      'DEMAND',
      values(fixtureText('values_demand.csv'), 'values_demand.csv'),
      { jobId: nextJobId() },
    );
    expect(again).toMatchObject({
      ok: true,
      stats: { cellsCreated: 0, cellsUpdated: 0, cellsUnchanged: first.stats['cellsInFile'] },
    });
    expect(again.scenarioVersions).toBeUndefined();
    expect(again.scenarioOutcomes).toEqual([{ scenario: 'BASELINE', status: 'unchanged' }]);
    expect((await harness.memory.modelHead()).version).toBe(modelBefore);
    expect(await harness.memory.tail(harness.document.scenarios[0]?.id as string)).toEqual(
      tailBefore,
    );
  });
});

describe('value imports', () => {
  it('writes one base per scenario, with the commit id import:<job>:<scenario>', async () => {
    const harness = await loadedHarness();
    const id = nextJobId();
    const report = await harness.pipeline.importValues(
      'DEMAND',
      values(
        lines(
          HEADER,
          'BASELINE,P50,SKU-001,SIT-06,1,2,3',
          'WORKING,P50,SKU-001,SIT-06,10,,30',
          'BASELINE,CONSENSUS,SKU-002,SIT-01,,5.5,-6.25',
        ),
      ),
      { jobId: id },
    );
    expect(report).toMatchObject({
      ok: true,
      stats: {
        rows: 3,
        weekColumns: 3,
        cellsInFile: 7,
        cellsCreated: 7,
        closedPeriodCellsWritten: 7,
      },
    });
    expect(report.scenarioOutcomes?.map((o) => [o.scenario, o.status])).toEqual([
      ['BASELINE', 'committed'],
      ['WORKING', 'committed'],
    ]);
    for (const code of ['BASELINE', 'WORKING']) {
      const scenario = harness.document.scenarios.find((s) => s.code === code)?.id as string;
      const tail = await harness.memory.tail(scenario);
      expect(tail).toMatchObject({ kind: 'base', commitId: `import:${id}:${code}` });
      expect(report.scenarioVersions?.[code]).toBe(tail?.version);
    }
    const at = (
      scenario: string,
      measure: string,
      product: string,
      location: string,
      week: string,
    ) => cellAt(harness, scenario, 'DEMAND', measure, [product, location], week);
    expect(await at('BASELINE', 'P50', 'SKU-001', 'SIT-06', 'Y2025-W02')).toBe(2);
    expect(await at('WORKING', 'P50', 'SKU-001', 'SIT-06', 'Y2025-W01')).toBe(10);
    expect(await at('WORKING', 'P50', 'SKU-001', 'SIT-06', 'Y2025-W02')).toBeNull();
    expect(await at('BASELINE', 'CONSENSUS', 'SKU-002', 'SIT-01', 'Y2025-W03')).toBe(-6.25);
    expect(await at('BASELINE', 'CONSENSUS', 'SKU-002', 'SIT-01', 'Y2025-W01')).toBeNull();
    // Another instance reads the same state from the log.
    const other = { ...harness, registry: harness.otherInstance() };
    expect(
      await cellAt(other, 'BASELINE', 'DEMAND', 'P50', ['SKU-001', 'SIT-06'], 'Y2025-W03'),
    ).toBe(3);
  });

  it('keeps every cell the file does not set, and never clears one with an empty cell', async () => {
    const harness = await loadedHarness();
    await harness.pipeline.importValues(
      'DEMAND',
      values(
        lines(HEADER, 'BASELINE,P50,SKU-001,SIT-06,1,2,3', 'BASELINE,P50,SKU-002,SIT-01,4,5,6'),
      ),
      { jobId: nextJobId() },
    );
    const report = await harness.pipeline.importValues(
      'DEMAND',
      values(lines(HEADER, 'BASELINE,P50,SKU-001,SIT-06,9,,3')),
      { jobId: nextJobId() },
    );
    expect(report.stats).toMatchObject({
      cellsInFile: 2,
      cellsUpdated: 1,
      cellsUnchanged: 1,
      cellsCreated: 0,
    });
    const at = (product: string, location: string, week: string) =>
      cellAt(harness, 'BASELINE', 'DEMAND', 'P50', [product, location], week);
    expect(await at('SKU-001', 'SIT-06', 'Y2025-W01')).toBe(9);
    expect(await at('SKU-001', 'SIT-06', 'Y2025-W02')).toBe(2);
    expect(await at('SKU-002', 'SIT-01', 'Y2025-W03')).toBe(6);
    const blank = await harness.pipeline.importValues(
      'DEMAND',
      values(
        lines(
          'scenario_code,measure_code,PRODUCT,LOCATION,Y2025-W02',
          'BASELINE,P50,SKU-001,SIT-06,',
        ),
      ),
      { jobId: nextJobId() },
    );
    expect(blank).toMatchObject({ ok: true, stats: { cellsInFile: 0 } });
    expect(blank.scenarioVersions).toBeUndefined();
    expect(await at('SKU-001', 'SIT-06', 'Y2025-W02')).toBe(2);
  });

  it('accepts columns of the dimensions in any order, a byte order mark, CRLF and quoted fields', async () => {
    const harness = await loadedHarness();
    const report = await harness.pipeline.importValues(
      'DEMAND',
      values(
        '\uFEFFscenario_code,measure_code,LOCATION,PRODUCT,Y2025-W01\r\n\r\n"BASELINE",P50,SIT-06,"SKU-001"," 7 "\r\n',
      ),
      { jobId: nextJobId() },
    );
    expect(report.issues).toEqual([]);
    expect(
      await cellAt(harness, 'BASELINE', 'DEMAND', 'P50', ['SKU-001', 'SIT-06'], 'Y2025-W01'),
    ).toBe(7);
  });

  it('keeps the edits and holds that landed since, in the cells the file does not set', async () => {
    const harness = await loadedHarness();
    const scenario = harness.document.scenarios[0]?.id as string;
    const model = await harness.models.current();
    const cube = model.document.cubes.find((c) => c.code === 'DEMAND');
    const measure = model.document.measures.find((m) => m.code === 'CONSENSUS');
    let raced = 0;
    harness.hooked.beforeAppend = async (entry) => {
      if (entry.kind !== 'base' || raced > 0) {
        return;
      }
      raced += 1;
      // An edit of another instance lands between the import's read of the scenario and its append.
      const other = harness.otherInstance();
      const outcome = await other.commit(scenario, {
        epoch: model.document.modelVersion,
        plan: (state) => {
          const loaded = state.cubes.get(cube?.id as string);
          const measureId = measure?.id as string;
          return {
            payload: encodeDelta({
              source: 'ui',
              cubes: [
                {
                  cubeId: cube?.id as string,
                  cells: [{ measureId, row: 0, week: 0, value: 777 }],
                  holds: [],
                },
              ],
              audit: [],
              // The writer records what the edit does to the value counts (design §14.3).
              effects: countEffects([
                {
                  measureId,
                  intersectionId: loaded?.structure.rowIds[0] as string,
                  before: loaded?.cube.baseValue(measureId, 0, 0) ?? null,
                  after: 777,
                },
              ]),
            }),
            result: undefined,
          };
        },
      });
      expect(outcome.status).toBe('committed');
    };
    const report = await harness.pipeline.importValues(
      'DEMAND',
      values(lines(HEADER, 'BASELINE,CONSENSUS,SKU-002,SIT-01,1,2,3')),
      { jobId: nextJobId() },
    );
    harness.hooked.beforeAppend = undefined;
    expect(report.ok).toBe(true);
    expect(raced).toBe(1);
    const history = await harness.memory.range(scenario, 1, 99);
    // The import lost the race, planned again on the edit, and landed after it: edit, then base.
    expect(history.slice(-2).map((entry) => entry.kind)).toEqual(['delta', 'base']);
    const fresh = harness.otherInstance();
    await fresh.read(scenario, (view) => {
      const loaded = view.state.cubes.get(cube?.id as string);
      const weeks = loaded?.structure.weekCount as number;
      expect(loaded?.values.get(measure?.id as string)?.[0 * weeks + 0]).toBe(777);
    });
    expect(
      await cellAt(harness, 'BASELINE', 'DEMAND', 'CONSENSUS', ['SKU-002', 'SIT-01'], 'Y2025-W02'),
    ).toBe(2);
  });

  it('reads interleaved scenarios from a split on disk and gives the same result', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'demandpro-spill-test-'));
    try {
      const rows: string[] = [HEADER];
      // Existing intersections, with the scenarios alternating line by line.
      const pairs = [
        ['SKU-001', 'SIT-06'],
        ['SKU-001', 'SIT-07'],
        ['SKU-002', 'SIT-01'],
        ['SKU-002', 'SIT-03'],
        ['SKU-003', 'SIT-02'],
        ['SKU-003', 'SIT-07'],
        ['SKU-004', 'SIT-07'],
        ['SKU-004', 'SIT-12'],
      ] as const;
      pairs.forEach(([product, location], index) => {
        const scenario = index % 2 === 0 ? 'BASELINE' : 'WORKING';
        rows.push(
          `${scenario},P50,${product},${location},${String(index)},${String(index + 100)},`,
        );
      });
      const text = lines(...rows);
      const grouped = await loadedHarness();
      const interleaved = await loadedHarness({ spillDirectory: directory, maxRanges: 2 });
      const [a, b] = await Promise.all([
        grouped.pipeline.importValues('DEMAND', values(text), { jobId: nextJobId() }),
        interleaved.pipeline.importValues('DEMAND', values(text), { jobId: nextJobId() }),
      ]);
      expect([a.issues, b.issues]).toEqual([[], []]);
      expect(b.stats).toEqual(a.stats);
      for (const [scenario, product, location, week, expected] of [
        ['BASELINE', 'SKU-001', 'SIT-06', 'Y2025-W01', 0],
        ['WORKING', 'SKU-001', 'SIT-07', 'Y2025-W02', 101],
        ['BASELINE', 'SKU-003', 'SIT-02', 'Y2025-W01', 4],
        ['WORKING', 'SKU-004', 'SIT-12', 'Y2025-W02', 107],
      ] as const) {
        for (const harness of [grouped, interleaved]) {
          expect(await cellAt(harness, scenario, 'DEMAND', 'P50', [product, location], week)).toBe(
            expected,
          );
        }
      }
      // The split files are removed when the import ends.
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('fails one scenario and still commits the others, and says so in the report', async () => {
    const harness = await loadedHarness();
    // WORKING's commit fails: a model change holds it (frozen) for longer than the writer waits.
    const working = harness.document.scenarios.find((s) => s.code === 'WORKING')?.id as string;
    const real = harness.registry.commit.bind(harness.registry);
    harness.registry.commit = (async (id, request) => {
      if (id === working) {
        const { CellRequestError } = await import('../cells/errors');
        throw new CellRequestError(
          409,
          'model_changing',
          'Another model change is in progress; try again shortly',
        );
      }
      return real(id, request);
    }) as typeof harness.registry.commit;
    const report = await harness.pipeline.importValues(
      'DEMAND',
      values(
        lines(HEADER, 'BASELINE,P50,SKU-001,SIT-06,1,2,3', 'WORKING,P50,SKU-001,SIT-06,4,5,6'),
      ),
      { jobId: nextJobId() },
    );
    expect(report.ok).toBe(false);
    expect(report.scenarioOutcomes).toEqual([
      { scenario: 'BASELINE', status: 'committed', version: expect.any(Number) as number },
      {
        scenario: 'WORKING',
        status: 'failed',
        message: 'Another model change is in progress; try again shortly',
      },
    ]);
    expect(report.issues).toEqual([
      {
        file: 'values.csv',
        row: 0,
        reason: 'scenario "WORKING": Another model change is in progress; try again shortly',
      },
    ]);
    expect(report.scenarioVersions).toBeUndefined();
    expect(
      await cellAt(harness, 'BASELINE', 'DEMAND', 'P50', ['SKU-001', 'SIT-06'], 'Y2025-W01'),
    ).toBe(1);
  });

  it('fails a scenario cleanly when the model changed after the file was checked', async () => {
    const harness = await loadedHarness();
    const real = harness.registry.commit.bind(harness.registry);
    harness.registry.commit = (async (id, request) =>
      real(id, { ...request, epoch: request.epoch - 1 })) as typeof harness.registry.commit;
    const report = await harness.pipeline.importValues(
      'DEMAND',
      values(lines(HEADER, 'BASELINE,P50,SKU-001,SIT-06,1,2,3')),
      { jobId: nextJobId() },
    );
    expect(report.scenarioOutcomes).toEqual([
      {
        scenario: 'BASELINE',
        status: 'failed',
        message: 'the model changed while the import was running; upload the file again',
      },
    ]);
  });
});

describe('what the import rejects, and how it says so', () => {
  let harness: ImportHarness;
  beforeAll(async () => {
    harness = await loadedHarness();
  });
  afterAll(() => undefined);

  /** The report of a rejected import; nothing was written to any scenario or the model. */
  async function rejected(run: () => Promise<ImportReport>): Promise<ImportReport> {
    const before = JSON.stringify([
      await harness.memory.modelHead(),
      ...(await Promise.all(harness.document.scenarios.map((s) => harness.memory.tail(s.id)))),
    ]);
    const report = await run();
    expect(report.ok).toBe(false);
    const after = JSON.stringify([
      await harness.memory.modelHead(),
      ...(await Promise.all(harness.document.scenarios.map((s) => harness.memory.tail(s.id)))),
    ]);
    expect(after).toBe(before);
    return report;
  }
  const valuesFile = (text: string) => () =>
    harness.pipeline.importValues('DEMAND', values(text), { jobId: nextJobId() });
  const membersFile = (text: string, levels?: string) => () =>
    harness.pipeline.importMembers(
      {
        members: textSource('members.csv', text),
        ...(levels === undefined ? {} : { levels: textSource('levels.csv', levels) }),
      },
      { jobId: nextJobId() },
    );
  const MEMBER_HEADER = 'dimension_code,code,name,parent_code,depth,sort_order,attributes';

  it('rejects value rows that are malformed, with their row numbers, before anything else', async () => {
    const report = await rejected(
      valuesFile(
        lines(
          'scenario_code,measure_code,PRODUCT,LOCATION,Y2025-W01,Y2025-W02',
          'NOPE,P50,SKU-001,SIT-06,1,2',
          'BASELINE,GHOST,SKU-001,SIT-06,1,2',
          'BASELINE,P50,SKU-001,SIT-06,abc,2',
          'BASELINE,P50,SKU-001,SIT-06,1.1234567,2',
          'BASELINE,P50,SKU-001,SIT-06,1',
          ',P50,SKU-001,SIT-06,1,2',
          'BASELINE,P50,,SIT-06,1,2',
          'BASELINE,P50,"SKU-001,SIT-06,1,2',
        ),
      ),
    );
    expect(reasons(report)).toEqual([
      '4:Y2025-W01: "abc" is not a decimal number (up to 12 whole digits and 6 decimals)',
      '5:Y2025-W01: "1.1234567" is not a decimal number (up to 12 whole digits and 6 decimals)',
      '6:expected 6 fields, found 5',
      '7:scenario_code and measure_code are required',
      '8:PRODUCT is empty',
      '9:unterminated quoted field',
    ]);
    expect(report.stats).toEqual({ rows: 2, weekColumns: 2 });
  });

  it('reports unknown scenarios, measures and members once the file is well formed', async () => {
    const report = await rejected(
      valuesFile(
        lines(
          'scenario_code,measure_code,PRODUCT,LOCATION,Y2025-W01',
          'NOPE,P50,SKU-001,SIT-06,1',
          'BASELINE,GHOST,SKU-001,SIT-06,1',
          'BASELINE,AVG_SELLING_PRICE,SKU-001,SIT-06,1',
          'BASELINE,P50,GHOST,SIT-06,1',
          'BASELINE,P50,SKU-001,SIT-06,1',
          'BASELINE,P50,SKU-001,SIT-06,2',
        ),
      ),
    );
    expect(report.issues).toEqual([
      {
        file: 'values.csv',
        row: 2,
        column: 'scenario_code',
        reason: 'unknown scenario code "NOPE"',
      },
      {
        file: 'values.csv',
        row: 3,
        column: 'measure_code',
        reason: 'unknown measure code "GHOST"',
      },
      {
        file: 'values.csv',
        row: 4,
        column: 'measure_code',
        reason: 'measure "AVG_SELLING_PRICE" does not belong to cube "DEMAND"',
      },
      {
        file: 'values.csv',
        row: 5,
        column: 'PRODUCT',
        reason: 'unknown member code "GHOST" in dimension "PRODUCT"',
      },
    ]);
  });

  it('reports a missing intersection and a cell given twice', async () => {
    const report = await rejected(
      valuesFile(
        lines(
          'scenario_code,measure_code,PRODUCT,LOCATION,Y2025-W01',
          'BASELINE,P50,SKU-001,SIT-01,1',
          'BASELINE,P50,SKU-001,SIT-06,1',
          'BASELINE,P50,SKU-001,SIT-06,2',
          'WORKING,P50,SKU-001,SIT-06,3',
        ),
      ),
    );
    expect(reasons(report)).toEqual([
      expect.stringMatching(
        /^2:no intersection for \(SKU-001, SIT-01\): import the intersections first$/,
      ) as string,
      '4:duplicate of row 3',
    ]);
  });

  it('rejects unknown and non-week period columns, an archived scenario and a bad header', async () => {
    const weeks = await rejected(
      valuesFile(
        'scenario_code,measure_code,PRODUCT,LOCATION,Y2025-W01,Y2099-W01,Y2025-M01\nBASELINE,P50,SKU-001,SIT-06,1,2,3\n',
      ),
    );
    expect(weeks.issues.map((issue) => `${issue.row}:${issue.column}:${issue.reason}`)).toEqual([
      '1:Y2099-W01:unknown period "Y2099-W01": it is not in the time dimension',
      '1:Y2025-M01:"Y2025-M01" is not a week: values are stored per week',
    ]);
    const none = await rejected(valuesFile('scenario_code,measure_code,PRODUCT,LOCATION\n'));
    expect(none.issues[0]?.reason).toBe('the file has no week columns');
    const twice = await rejected(
      valuesFile('scenario_code,measure_code,PRODUCT,LOCATION,Y2025-W01,Y2025-W01\n'),
    );
    expect(twice.issues[0]?.reason).toBe('week column "Y2025-W01" appears more than once');
    const wrong = await rejected(valuesFile('scenario,measure,PRODUCT,LOCATION,Y2025-W01\n'));
    expect(wrong.issues).toEqual([
      {
        file: 'values.csv',
        row: 1,
        reason:
          'expected the columns scenario_code, measure_code, then PRODUCT, LOCATION, then one column per week',
      },
    ]);
    const dimensions = await rejected(
      valuesFile('scenario_code,measure_code,PRODUCT,REGION,Y2025-W01\n'),
    );
    expect(dimensions.issues[0]?.reason).toContain(
      'expected one column per cube dimension (PRODUCT, LOCATION)',
    );
    const empty = await rejected(valuesFile(''));
    expect(empty.issues).toEqual([
      { file: 'values.csv', row: 0, reason: 'the file is empty: a header row is required' },
    ]);
  });

  it('rejects an archived scenario', async () => {
    const document = fixtureDocument();
    document.scenarios.push({
      id: String(document.nextId.scenario),
      code: 'OLD',
      name: 'Old',
      isDefault: false,
      status: 'archived',
    });
    document.nextId.scenario += 1;
    const archived = await importHarness(document);
    await archived.pipeline.importMembers(
      {
        levels: textSource('levels.csv', fixtureText('levels.csv')),
        members: textSource('members.csv', fixtureText('members.csv')),
      },
      { jobId: nextJobId() },
    );
    const report = await archived.pipeline.importValues(
      'DEMAND',
      values('scenario_code,measure_code,PRODUCT,LOCATION,Y2025-W01\nOLD,P50,SKU-001,SIT-06,1\n'),
      { jobId: nextJobId() },
    );
    expect(report.issues[0]?.reason).toBe('scenario "OLD" is archived');
  });

  it('reports an unknown cube', async () => {
    const values = await harness.pipeline.importValues('NOPE', textValuesSource('v.csv', 'A\n'), {
      jobId: nextJobId(),
    });
    expect(values).toMatchObject({
      ok: false,
      issues: [{ file: '', row: 0, reason: 'unknown cube "NOPE"' }],
    });
    const intersections = await harness.pipeline.importIntersections(
      'NOPE',
      textSource('i.csv', 'A\n1\n'),
      {
        jobId: nextJobId(),
      },
    );
    expect(intersections).toMatchObject({
      ok: false,
      issues: [{ row: 0, reason: 'unknown cube "NOPE"' }],
    });
  });

  it('refuses a file that cannot finish within the Lambda limit, before reading it', async () => {
    const huge: ValuesFileSource = {
      name: 'huge.csv',
      bytes: LAMBDA_MAX_BYTES + 1,
      openRange: () => Promise.reject(new Error('the pre-check must not open the file')),
    };
    const report = await rejected(() =>
      harness.pipeline.importValues('DEMAND', huge, { jobId: nextJobId(), limit: 'lambda' }),
    );
    expect(report.issues[0]).toMatchObject({
      file: 'huge.csv',
      row: 0,
      reason: expect.stringContaining('15-minute import limit') as string,
    });
  });

  it('rejects members that name an unknown dimension, the time dimension or the reserved code', async () => {
    const unknown = await rejected(membersFile(lines(MEMBER_HEADER, 'NOPE,A,A,,0,1,')));
    expect(unknown.issues).toEqual([
      {
        file: 'members.csv',
        row: 2,
        column: 'dimension_code',
        reason: 'unknown dimension code "NOPE"',
      },
    ]);
    const refused = await rejected(
      membersFile(lines(MEMBER_HEADER, 'TIME,X,X,,0,1,', 'PRODUCT,ALL,All again,,0,1,')),
    );
    expect(refused.issues.map((issue) => issue.reason)).toEqual([
      expect.stringContaining('time dimension') as string,
      expect.stringContaining('reserved') as string,
    ]);
  });

  it('reports orphans, cycles and level or depth mistakes with their rows', async () => {
    const orphans = await rejected(
      membersFile(
        lines(MEMBER_HEADER, 'PRODUCT,NEW-1,New,GHOST,1,1,', 'PRODUCT,NEW-2,New 2,ALSO-GHOST,1,2,'),
      ),
    );
    expect(orphans.issues).toHaveLength(2);
    expect(orphans.issues[0]).toMatchObject({
      row: 2,
      column: 'parent_code',
      reason: expect.stringContaining('orphan: parent "GHOST"') as string,
    });
    const cycles = await rejected(
      membersFile(
        lines(
          MEMBER_HEADER,
          'PRODUCT,C-A,A,C-B,1,1,',
          'PRODUCT,C-B,B,C-A,1,2,',
          'PRODUCT,C-S,Self,C-S,1,3,',
        ),
      ),
    );
    expect(
      cycles.issues.filter((issue) => issue.reason.startsWith('cycle')).map((i) => i.row),
    ).toEqual([2, 3, 4]);
    const depths = await rejected(
      membersFile(
        lines(
          MEMBER_HEADER,
          'PRODUCT,D-1,Top at wrong depth,,2,1,',
          'PRODUCT,D-2,Child at wrong depth,CAT-01,3,1,',
          'PRODUCT,D-3,Depth without level,CAT-01,7,1,',
        ),
      ),
    );
    expect(reasons(depths)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^2:depth 2 is wrong for a member without a parent/) as string,
        expect.stringMatching(
          /^3:depth 3 is wrong: its parent "CAT-01" is at depth 0, so it must be 1/,
        ) as string,
        expect.stringMatching(/^4:no level is defined at depth 7/) as string,
      ]),
    );
  });

  it('reports duplicate members, bad numbers and bad attributes, and a header that does not match', async () => {
    const report = await rejected(
      membersFile(
        lines(
          MEMBER_HEADER,
          'PRODUCT,DUP,One,,0,1,',
          'PRODUCT,DUP,Two,,0,2,',
          'PRODUCT,BAD-DEPTH,Bad,,x,1,',
          'PRODUCT,BAD-JSON,Bad,,0,1,{nope',
          'PRODUCT,NESTED,Bad,,0,1,"{""a"":{""b"":1}}"',
          'PRODUCT,SHORT',
        ),
      ),
    );
    expect(report.issues.map((issue) => issue.row)).toEqual([4, 5, 6, 7]);
    expect(report.issues[0]?.reason).toContain('depth must be a whole number');
    expect(report.issues[1]?.reason).toContain('JSON object');
    expect(report.issues[2]?.reason).toContain('string, number, boolean or null');
    expect(report.issues[3]?.reason).toContain('expected 7 fields, found 2');
    const header = await rejected(membersFile('code,name\nA,B\n'));
    expect(header.issues).toEqual([
      {
        file: 'members.csv',
        row: 1,
        reason: expect.stringContaining('expected the columns dimension_code') as string,
      },
    ]);
    expect((await rejected(membersFile(''))).issues[0]).toMatchObject({ row: 0 });
    const duplicate = await rejected(
      membersFile(lines(MEMBER_HEADER, 'PRODUCT,DUP,One,,0,1,', 'PRODUCT,DUP,Two,,0,2,')),
    );
    expect(duplicate.issues).toEqual([
      {
        file: 'members.csv',
        row: 3,
        column: 'code',
        reason: 'member "DUP" of "PRODUCT" is already listed on row 2',
      },
    ]);
  });

  it('rejects level names and depths that conflict with the model or each other', async () => {
    const report = await rejected(
      membersFile(
        `${MEMBER_HEADER}\n`,
        lines(
          'dimension_code,depth,name',
          'PRODUCT,0,Renamed',
          'PRODUCT,9,Category',
          'PRODUCT,8,Twice',
          'PRODUCT,7,Twice',
          'PRODUCT,7,Other',
        ),
      ),
    );
    expect(reasons(report)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('depth 0 of "PRODUCT" is already named "Category"') as string,
        expect.stringContaining(
          'level name "Category" of "PRODUCT" is already used at depth 0',
        ) as string,
        expect.stringContaining(
          'level name "Twice" of "PRODUCT" is already used at depth 8',
        ) as string,
        expect.stringContaining('level depth 7 of "PRODUCT" is already listed on row 5') as string,
      ]),
    );
  });

  it('refuses to change the level of a member with children, or to add children to an intersection member', async () => {
    const level = await rejected(membersFile(lines(MEMBER_HEADER, 'PRODUCT,FAM-01,Moved,,0,1,')));
    expect(level.issues.map((issue) => issue.reason)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('has children, so its level cannot change') as string,
      ]),
    );
    const leaf = await rejected(
      membersFile(
        lines(MEMBER_HEADER, 'PRODUCT,BELOW-SKU,Below,SKU-001,4,1,'),
        lines('dimension_code,depth,name', 'PRODUCT,4,Extra'),
      ),
    );
    expect(leaf.issues.map((issue) => issue.reason)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('used by intersections and cannot get children') as string,
      ]),
    );
  });

  it('lists every offending row up to the cap, and still counts the rest', async () => {
    const rows = [MEMBER_HEADER];
    for (let index = 0; index < 50; index += 1) {
      rows.push(`PRODUCT,ORPHAN-${String(index)},Orphan,GHOST,1,${String(index)},`);
    }
    const report = await rejected(() =>
      harness.pipeline.importMembers(
        { members: textSource('members.csv', lines(...rows)) },
        { jobId: nextJobId(), maxIssues: 10 },
      ),
    );
    expect(report.issues).toHaveLength(10);
    expect(report.totalIssues).toBe(50);
    expect(report.truncated).toBe(true);
    expect(report.issues.map((issue) => issue.row)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it('does not merge any row when one row is invalid', async () => {
    await rejected(
      membersFile(
        lines(MEMBER_HEADER, 'PRODUCT,FINE-ONE,Fine,,0,99,', 'PRODUCT,BROKEN,Broken,GHOST,1,1,'),
      ),
    );
    const model = await harness.models.current();
    const product = model.document.dimensions.find((d) => d.code === 'PRODUCT');
    expect(product?.members.codes).not.toContain('FINE-ONE');
  });

  it('rejects intersections with unknown, non-leaf and duplicate members, and a wrong header', async () => {
    const report = await rejected(() =>
      harness.pipeline.importIntersections(
        'DEMAND',
        textSource(
          'intersections_demand.csv',
          lines(
            'PRODUCT,LOCATION',
            'GHOST,SIT-06',
            'FAM-01,SIT-06',
            'SKU-001,ALL',
            'SKU-001,SIT-06',
            'SKU-001,SIT-06',
            'SKU-002,SIT-06',
          ),
        ),
        { jobId: nextJobId() },
      ),
    );
    expect(
      report.issues.map((issue) => `${issue.row}:${issue.column ?? ''}:${issue.reason}`),
    ).toEqual([
      '2:PRODUCT:unknown member code "GHOST" in dimension "PRODUCT"',
      '3:PRODUCT:member "FAM-01" of "PRODUCT" is not a leaf member: intersections use leaf members only',
      '4:LOCATION:"ALL" is the system root of "LOCATION" and cannot be part of an intersection',
      '6::duplicate of row 5',
    ]);
    const wrong = await rejected(() =>
      harness.pipeline.importIntersections(
        'DEMAND',
        textSource('w.csv', 'PRODUCT,REGION\nSKU-001,SIT-06\n'),
        {
          jobId: nextJobId(),
        },
      ),
    );
    expect(wrong.issues[0]?.reason).toContain(
      'expected one column per cube dimension (PRODUCT, LOCATION)',
    );
  });

  it('accepts intersection columns in any order', async () => {
    const swapped = await harness.pipeline.importIntersections(
      'DEMAND',
      textSource('swapped.csv', 'LOCATION,PRODUCT\nSIT-06,SKU-001\n'),
      { jobId: nextJobId() },
    );
    expect(swapped).toMatchObject({
      ok: true,
      stats: { intersectionsCreated: 0, intersectionsExisting: 1 },
    });
  });

  it('merges updates to existing members and new members under existing parents as one model change', async () => {
    const before = (await harness.memory.modelHead()).version;
    const report = await harness.pipeline.importMembers(
      {
        members: textSource(
          'members.csv',
          lines(
            MEMBER_HEADER,
            'PRODUCT,CAT-01,Renamed category,,0,1,"{""tier"":""A""}"',
            'PRODUCT,NEW-FAM,New family,CAT-01,1,9,',
          ),
        ),
      },
      { jobId: nextJobId(), user: 'admin@example.com' },
    );
    expect(report).toMatchObject({ ok: true, stats: { membersCreated: 1, membersUpdated: 1 } });
    const head = await harness.memory.modelHead();
    expect(head.version).toBe(before + 1);
    expect(head.change).toMatchObject({ user: 'admin@example.com', entity: 'member' });
    const model = await harness.models.current();
    const product = model.document.dimensions.find((d) => d.code === 'PRODUCT');
    const row = product?.members.codes.indexOf('CAT-01') as number;
    expect(product?.members.names[row]).toBe('Renamed category');
    expect(product?.members.attributes['tier']?.[row]).toBe('A');
    expect(product?.members.codes).toContain('NEW-FAM');
    // Put it back so the other tests see the fixture.
    await harness.pipeline.importMembers(
      { members: textSource('members.csv', fixtureText('members.csv')) },
      { jobId: nextJobId() },
    );
  });
});
