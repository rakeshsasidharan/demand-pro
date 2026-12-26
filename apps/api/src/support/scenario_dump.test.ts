import { describe, expect, it } from 'vitest';
import { editOf, holdOf, leavesOf, replicaHarness, weeksOf } from '../cells/replica_test_support';
import type { ModelDocument } from '../model_document/document';
import { ModelCache } from '../model_document/loaded_model';
import { dimensionByCode } from '../model_document/test_support';
import { fixtureText, loadedHarness, cellAt, nextJobId } from '../import_pipeline/test_support';
import { textValuesSource } from '../import_pipeline/values_source';
import { csvCell, dumpScenario, formatDumpNumber, type LineSink } from './scenario_dump';

class Lines implements LineSink {
  public readonly lines: string[] = [];
  public write(line: string): void {
    this.lines.push(line);
  }
}

describe('csvCell and formatDumpNumber', () => {
  it('quotes only what needs it', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
  });

  it('writes numbers the import reads back: no exponent, at most 6 decimals, no trailing zeros', () => {
    expect(formatDumpNumber(12)).toBe('12');
    expect(formatDumpNumber(-0.5)).toBe('-0.5');
    expect(formatDumpNumber(1234567.123456)).toBe('1234567.123456');
    expect(formatDumpNumber(0.1 + 0.2)).toBe('0.3');
    expect(formatDumpNumber(1e-7)).toBe('0');
    expect(formatDumpNumber(123456789012)).toBe('123456789012');
  });
});

describe('dumpScenario', () => {
  it('rejects a scenario or a cube the model does not have', async () => {
    const harness = await loadedHarness();
    const model = await harness.models.current();
    const sinks = { values: new Lines(), holds: new Lines() };
    await expect(dumpScenario(harness.registry, model, 'NOPE', 'DEMAND', sinks)).rejects.toThrow(
      'unknown scenario "NOPE"',
    );
    const scenario = model.document.scenarios[0]?.code as string;
    await expect(dumpScenario(harness.registry, model, scenario, 'NOPE', sinks)).rejects.toThrow(
      'unknown cube "NOPE"',
    );
  });

  it('writes only the header for a scenario with no values', async () => {
    const harness = await loadedHarness();
    const model = await harness.models.current();
    const scenario = model.document.scenarios[0]?.code as string;
    const sinks = { values: new Lines(), holds: new Lines() };
    const result = await dumpScenario(harness.registry, model, scenario, 'DEMAND', sinks);
    expect(result).toMatchObject({ valueRows: 0, valueCells: 0, holdRows: 0, heldCells: 0 });
    expect(sinks.values.lines).toHaveLength(1);
    expect(sinks.values.lines[0]).toMatch(/^scenario_code,measure_code,[^,]+,/);
    expect(sinks.holds.lines).toEqual(sinks.values.lines);
  });

  it('dumps what an import wrote, and imports back into an empty environment with identical cells', async () => {
    const source = await loadedHarness();
    const report = await source.pipeline.importValues(
      'DEMAND',
      textValuesSource('values_demand.csv', fixtureText('values_demand.csv')),
      { jobId: nextJobId() },
    );
    expect(report.issues).toEqual([]);
    const model = await source.models.current();
    const { document } = model;
    const demand = document.cubes.find((cube) => cube.code === 'DEMAND');
    const scenarioCodes = document.scenarios.map((scenario) => scenario.code);

    // Dump every scenario of the cube from the first environment.
    const dumps = new Map<string, Lines>();
    let cells = 0;
    for (const code of scenarioCodes) {
      const values = new Lines();
      const result = await dumpScenario(source.registry, model, code, 'DEMAND', {
        values,
        holds: new Lines(),
      });
      dumps.set(code, values);
      cells += result.valueCells;
    }
    expect(cells).toBeGreaterThan(0);
    expect(demand).toBeDefined();

    // Import every dump into a second, empty environment (members and intersections only).
    const target = await loadedHarness();
    for (const [code, values] of dumps) {
      if (values.lines.length === 1) {
        continue;
      }
      const imported = await target.pipeline.importValues(
        'DEMAND',
        textValuesSource(`${code}.csv`, `${values.lines.join('\n')}\n`),
        { jobId: nextJobId() },
      );
      expect(imported.issues).toEqual([]);
    }

    // Every cell of every scenario and measure is the same in both environments.
    const targetModel = await target.models.current();
    let compared = 0;
    for (const [code, values] of dumps) {
      const [header = '', ...rows] = values.lines;
      const columns = header.split(',');
      for (const line of rows) {
        const fields = line.split(',');
        const [scenario, measure, ...rest] = fields as [string, string, ...string[]];
        const dimensionCount = (demand?.dimensionIds.length ?? 0) as number;
        const members = rest.slice(0, dimensionCount);
        for (const [offset, week] of columns.slice(2 + dimensionCount).entries()) {
          const expected = await cellAt(source, scenario, 'DEMAND', measure, members, week);
          const actual = await cellAt(target, scenario, 'DEMAND', measure, members, week);
          expect(actual, `${code} ${measure} ${members.join('/')} ${week}`).toBe(expected);
          const text = rest[dimensionCount + offset];
          expect(expected).toBe(text === '' ? null : Number(text));
          compared += 1;
        }
      }
    }
    expect(compared).toBeGreaterThan(0);
    expect(targetModel.document.scenarios.length).toBe(document.scenarios.length);
  }, 60_000);
});

describe('dumpScenario values and holds from edits', () => {
  it('writes an edited cell in the values file and a held cell in the holds file', async () => {
    const harness = await replicaHarness();
    const { edits, holds, registry } = harness.instance();
    const { document } = harness;
    const product = leavesOf(document, 'PRODUCT')[0] as string;
    const location = leavesOf(document, 'LOCATION')[0] as string;
    const [week1, week2] = weeksOf(document) as [string, string];
    await edits.edit(
      editOf(harness, { product, location, period: week1, value: 12, expected: null }),
    );
    await holds.setHeld(holdOf(harness, { product, location, period: week2 }, true));

    const head = await harness.log.modelHead();
    const model = await new ModelCache(harness.blobs).get(head.version, head.modelKey as string);
    const scenario = document.scenarios[0]?.code as string;
    const sinks = { values: new Lines(), holds: new Lines() };
    const result = await dumpScenario(registry, model, scenario, 'DEMAND', sinks);

    expect(result).toMatchObject({ valueRows: 1, valueCells: 1, holdRows: 1, heldCells: 1 });
    const productCode = dimensionByCode(document, 'PRODUCT').members.codes[
      dimensionByCode(document, 'PRODUCT').members.ids.indexOf(product)
    ] as string;
    const [header = '', valueLine = ''] = sinks.values.lines;
    const columns = header.split(',');
    expect(columns.slice(0, 2)).toEqual(['scenario_code', 'measure_code']);
    const cells = valueLine.split(',');
    expect(cells[0]).toBe(scenario);
    expect(cells[1]).toBe('FORECAST');
    expect(cells).toContain(productCode);
    expect(cells[columns.indexOf(weekCode(document, week1))]).toBe('12');
    expect(cells[columns.indexOf(weekCode(document, week2))]).toBe('');
    const heldCells = (sinks.holds.lines[1] ?? '').split(',');
    expect(heldCells[1]).toBe('FORECAST');
    expect(heldCells[columns.indexOf(weekCode(document, week2))]).toBe('1');
    expect(heldCells[columns.indexOf(weekCode(document, week1))]).toBe('');
  });
});

function weekCode(document: ModelDocument, id: string): string {
  const time = document.dimensions.find((dimension) => dimension.kind === 'time');
  return time?.members.codes[time.members.ids.indexOf(id)] as string;
}
