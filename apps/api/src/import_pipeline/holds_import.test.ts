import { describe, expect, it, vi } from 'vitest';
import { LAMBDA_MAX_BYTES } from '../import';
import { dumpScenario, type LineSink } from '../support/scenario_dump';
import { fixtureText, loadedHarness, nextJobId, type ImportHarness } from './test_support';
import { textValuesSource } from './values_source';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

class Lines implements LineSink {
  public readonly lines: string[] = [];
  public write(line: string): void {
    this.lines.push(line);
  }
}

const rows = (...lines: string[]): string => `${lines.join('\n')}\n`;

/** The weeks of the fixture's first year, closed ones first. */
async function weeks(harness: ImportHarness): Promise<{ open: string; closed: string }> {
  const { document } = await harness.models.current();
  const time = document.dimensions.find((dimension) => dimension.kind === 'time');
  const codes = time?.members.codes ?? [];
  const statuses = time?.members.statuses ?? [];
  const week = (status: string): string =>
    codes.find((code, at) => /^Y\d{4}-W\d\d$/.test(code) && statuses[at] === status) as string;
  return { open: week('open'), closed: week('closed') };
}

const header = (...weekCodes: string[]): string =>
  ['scenario_code', 'measure_code', 'PRODUCT', 'LOCATION', ...weekCodes].join(',');

async function heldCells(harness: ImportHarness, scenarioCode: string): Promise<string[]> {
  const model = await harness.models.current();
  const sink = new Lines();
  await dumpScenario(harness.registry, model.document, scenarioCode, 'DEMAND', {
    values: new Lines(),
    holds: sink,
  });
  return sink.lines.slice(1);
}

describe('holds import (#183)', () => {
  it('holds the marked cells, leaves the others as they are and reports the stats', async () => {
    const harness = await loadedHarness();
    const { open } = await weeks(harness);
    const report = await harness.pipeline.importHolds(
      'DEMAND',
      textValuesSource(
        'h.csv',
        rows(
          header(open),
          `BASELINE,CONSENSUS,SKU-001,SIT-06,1`,
          `BASELINE,CONSENSUS,SKU-002,SIT-01,`,
        ),
      ),
      { jobId: nextJobId() },
    );
    expect(report.issues).toEqual([]);
    expect(report).toMatchObject({ type: 'holds', ok: true });
    expect(report.stats).toMatchObject({ holdsCreated: 1, holdsUnchanged: 0, cellsInFile: 1 });
    expect(report.scenarioOutcomes?.map((o) => [o.scenario, o.status])).toEqual([
      ['BASELINE', 'committed'],
    ]);
    expect(await heldCells(harness, 'BASELINE')).toHaveLength(1);
  });

  it('writes nothing when every marked cell is already held, and never releases a hold', async () => {
    const harness = await loadedHarness();
    const { open } = await weeks(harness);
    const file = rows(header(open), `BASELINE,CONSENSUS,SKU-001,SIT-06,1`);
    await harness.pipeline.importHolds('DEMAND', textValuesSource('h.csv', file), {
      jobId: nextJobId(),
    });
    const again = await harness.pipeline.importHolds('DEMAND', textValuesSource('h.csv', file), {
      jobId: nextJobId(),
    });
    expect(again.scenarioOutcomes).toEqual([{ scenario: 'BASELINE', status: 'unchanged' }]);
    expect(again.stats).toMatchObject({ holdsCreated: 0, holdsUnchanged: 1 });
    // A file with an empty cell for the held one leaves the hold in place.
    const empty = await harness.pipeline.importHolds(
      'DEMAND',
      textValuesSource('h.csv', rows(header(open), `BASELINE,CONSENSUS,SKU-001,SIT-06,`)),
      { jobId: nextJobId() },
    );
    expect(empty.ok).toBe(true);
    expect(await heldCells(harness, 'BASELINE')).toHaveLength(1);
  });

  it('does not change a value, and keeps the holds the file does not name', async () => {
    const harness = await loadedHarness();
    const { open } = await weeks(harness);
    await harness.pipeline.importValues(
      'DEMAND',
      textValuesSource('v.csv', rows(header(open), `BASELINE,CONSENSUS,SKU-001,SIT-06,42`)),
      { jobId: nextJobId() },
    );
    await harness.pipeline.importHolds(
      'DEMAND',
      textValuesSource('h1.csv', rows(header(open), `BASELINE,CONSENSUS,SKU-001,SIT-06,1`)),
      { jobId: nextJobId() },
    );
    await harness.pipeline.importHolds(
      'DEMAND',
      textValuesSource('h2.csv', rows(header(open), `BASELINE,CONSENSUS,SKU-002,SIT-01,1`)),
      { jobId: nextJobId() },
    );
    expect(await heldCells(harness, 'BASELINE')).toHaveLength(2);
    const sink = new Lines();
    await dumpScenario(
      harness.registry,
      (await harness.models.current()).document,
      'BASELINE',
      'DEMAND',
      {
        values: sink,
        holds: new Lines(),
      },
    );
    expect(sink.lines[1]).toContain('42');
  });

  it('refuses cells of a closed period, with their row numbers, and writes nothing', async () => {
    const harness = await loadedHarness();
    const { open, closed } = await weeks(harness);
    const report = await harness.pipeline.importHolds(
      'DEMAND',
      textValuesSource(
        'h.csv',
        rows(
          header(open, closed),
          `BASELINE,CONSENSUS,SKU-001,SIT-06,1,`,
          `BASELINE,CONSENSUS,SKU-002,SIT-01,1,1`,
        ),
      ),
      { jobId: nextJobId() },
    );
    expect(report.ok).toBe(false);
    expect(report.issues).toEqual([
      expect.objectContaining({
        row: 3,
        column: closed,
        reason: expect.stringContaining('closed'),
      }),
    ]);
    expect(await heldCells(harness, 'BASELINE')).toEqual([]);
  });

  it('refuses a cell that does not exist, a marker that is not 1 and a read-only measure', async () => {
    const harness = await loadedHarness();
    const { open } = await weeks(harness);
    const missing = await harness.pipeline.importHolds(
      'DEMAND',
      textValuesSource('h.csv', rows(header(open), `BASELINE,CONSENSUS,SKU-001,NOWHERE,1`)),
      { jobId: nextJobId() },
    );
    expect(missing.issues.map((issue) => issue.row)).toEqual([2]);
    const marker = await harness.pipeline.importHolds(
      'DEMAND',
      textValuesSource('h.csv', rows(header(open), `BASELINE,CONSENSUS,SKU-001,SIT-06,2`)),
      { jobId: nextJobId() },
    );
    expect(marker.issues).toEqual([
      expect.objectContaining({
        row: 2,
        column: open,
        reason: expect.stringContaining('marked 1'),
      }),
    ]);
    const readOnly = await harness.pipeline.importHolds(
      'DEMAND',
      textValuesSource('h.csv', rows(header(open), `BASELINE,P50,SKU-001,SIT-06,1`)),
      { jobId: nextJobId() },
    );
    expect(readOnly.issues).toEqual([
      expect.objectContaining({ row: 2, reason: expect.stringContaining('read-only') }),
    ]);
  });

  it('refuses a file over the Lambda limit before reading it', async () => {
    const harness = await loadedHarness();
    const big = textValuesSource('h.csv', 'x');
    const report = await harness.pipeline.importHolds(
      'DEMAND',
      { ...big, bytes: LAMBDA_MAX_BYTES + 1 },
      { jobId: nextJobId(), limit: 'lambda' },
    );
    expect(report.ok).toBe(false);
  });

  it('re-imports a dumped holds file into an empty environment with the same held cells', async () => {
    const source = await loadedHarness();
    const { open } = await weeks(source);
    await source.pipeline.importHolds(
      'DEMAND',
      textValuesSource(
        'h.csv',
        rows(
          header(open),
          `BASELINE,CONSENSUS,SKU-001,SIT-06,1`,
          `BASELINE,CONSENSUS,SKU-002,SIT-01,1`,
        ),
      ),
      { jobId: nextJobId() },
    );
    // The values file of the fixture is imported too, so the dump has both files.
    await source.pipeline.importValues(
      'DEMAND',
      textValuesSource('values_demand.csv', fixtureText('values_demand.csv')),
      { jobId: nextJobId() },
    );
    const model = await source.models.current();
    const target = await loadedHarness();
    let compared = 0;
    for (const scenario of model.document.scenarios) {
      const dump = new Lines();
      await dumpScenario(source.registry, model.document, scenario.code, 'DEMAND', {
        values: new Lines(),
        holds: dump,
      });
      if (dump.lines.length === 1) {
        continue;
      }
      const imported = await target.pipeline.importHolds(
        'DEMAND',
        textValuesSource(`${scenario.code}.csv`, `${dump.lines.join('\n')}\n`),
        { jobId: nextJobId() },
      );
      expect(imported.issues).toEqual([]);
      expect(await heldCells(target, scenario.code)).toEqual(dump.lines.slice(1));
      compared += dump.lines.length - 1;
    }
    expect(compared).toBe(2);
  });
});
