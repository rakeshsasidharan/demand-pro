import type {
  AttributeCellQueryResult,
  CellEditResult,
  HoldResult,
  PathStep,
} from '@demandpro/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { attributeStructureOf } from '../attribute_cube/attribute_state';
import { attributeHarness, step, type AttributeHarness } from '../cells/attribute_test_support';
import { editOf, holdOf, leavesOf, replicaHarness, weeksOf } from '../cells/replica_test_support';
import type {
  AttributeModelDocument,
  StandardAttributeDimension,
} from '../model_document/attribute_document';
import { convertToAttributes } from '../model_document/convert_attributes';
import type { ModelDocument } from '../model_document/document';
import { ModelCache } from '../model_document/loaded_model';
import { buildDemoDocument, dimensionByCode } from '../model_document/test_support';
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
    await expect(
      dumpScenario(harness.registry, model.document, 'NOPE', 'DEMAND', sinks),
    ).rejects.toThrow('unknown scenario "NOPE"');
    const scenario = model.document.scenarios[0]?.code as string;
    await expect(
      dumpScenario(harness.registry, model.document, scenario, 'NOPE', sinks),
    ).rejects.toThrow('unknown cube "NOPE"');
  });

  it('writes only the header for a scenario with no values', async () => {
    const harness = await loadedHarness();
    const model = await harness.models.current();
    const scenario = model.document.scenarios[0]?.code as string;
    const sinks = { values: new Lines(), holds: new Lines() };
    const result = await dumpScenario(harness.registry, model.document, scenario, 'DEMAND', sinks);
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
      const result = await dumpScenario(source.registry, model.document, code, 'DEMAND', {
        values,
        holds: new Lines(),
      });
      dumps.set(code, values);
      cells += result.valueCells;
    }
    expect(cells).toBeGreaterThan(0);
    expect(demand).toBeDefined();

    // Import every dump into a second, empty environment (main items and intersections only).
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
    const result = await dumpScenario(registry, model.document, scenario, 'DEMAND', sinks);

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

/**
 * A converted demo model (tech spec §4.6) with stored values on every measure and a worksheet
 * whose rows are the main items of the cube's dimensions: a path with one main item step per
 * dimension names exactly one intersection.
 */
interface ConvertedScenario {
  readonly document: AttributeModelDocument;
  readonly cubeId: string;
  readonly worksheetId: string;
  readonly dimensions: readonly StandardAttributeDimension[];
  readonly measureIds: Readonly<Record<'UNITS' | 'FORECAST' | 'PRICE', string>>;
  /** Stored values per measure id, `row * weekCount + week` (NaN for null). */
  readonly values: ReadonlyMap<string, Float64Array>;
}

function convertedScenario(): ConvertedScenario {
  const { document } = convertToAttributes(buildDemoDocument());
  const cube = document.cubes.find((candidate) => candidate.code === 'DEMAND');
  if (cube === undefined) {
    throw new Error('the demo model has no DEMAND cube');
  }
  const dimensions = cube.dimensionIds.map((id) => {
    const dimension = document.dimensions.find((candidate) => candidate.id === id);
    if (dimension?.kind !== 'standard') {
      throw new Error(`dimension ${id} is not a standard dimension`);
    }
    return dimension;
  });
  const measureId = (code: string): string =>
    document.measures.find((measure) => measure.code === code)?.id as string;
  const measureIds = {
    UNITS: measureId('UNITS'),
    FORECAST: measureId('FORECAST'),
    PRICE: measureId('PRICE'),
  };
  const template = document.worksheets[0];
  if (template === undefined) {
    throw new Error('the demo model has no worksheet');
  }
  const worksheetId = String(document.nextId.worksheet);
  document.worksheets.push({
    ...template,
    id: worksheetId,
    name: 'Main items',
    rows: dimensions.map((dimension) => ({
      dimensionId: dimension.id,
      attributeId: dimension.mainItem.attributeId,
    })),
    measureIds: Object.values(measureIds),
    defaultView: { rowDepth: dimensions.length, timeDepth: 1 },
  });
  document.nextId.worksheet += 1;

  // Units on a third of the cells, overrides of the forecast on some, a price where there are
  // units (its weight), and decimals the dump writes back exactly.
  const { rowCount, weekCount } = attributeStructureOf(document, cube.id);
  const column = (): Float64Array => new Float64Array(rowCount * weekCount).fill(Number.NaN);
  const units = column();
  const forecast = column();
  const price = column();
  for (let row = 0; row < rowCount; row += 1) {
    for (let week = 0; week < weekCount; week += 1) {
      const at = row * weekCount + week;
      if ((row + week) % 3 === 0) {
        units[at] = row * 10 + week + 0.5;
        if ((row + week) % 2 === 0) {
          price[at] = 1.25 + row;
        }
      }
      if ((row * 7 + week) % 11 === 0) {
        forecast[at] = 1000 + row - week * 0.25;
      }
    }
  }
  return {
    document,
    cubeId: cube.id,
    worksheetId,
    dimensions,
    measureIds,
    values: new Map([
      [measureIds.UNITS, units],
      [measureIds.FORECAST, forecast],
      [measureIds.PRICE, price],
    ]),
  };
}

/** The dump's lines by `measure|member codes`, with the cells after the key columns. */
function dumpedRows(lines: readonly string[], dimensionCount: number): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  for (const line of lines.slice(1)) {
    const [, measure, ...rest] = line.split(',') as [string, string, ...string[]];
    rows.set([measure, ...rest.slice(0, dimensionCount)].join('|'), rest.slice(dimensionCount));
  }
  return rows;
}

describe('dumpScenario on the attribute model', () => {
  let harness: AttributeHarness | undefined;
  afterEach(async () => {
    await harness?.close();
    harness = undefined;
  });

  it('lists the same cells as POST /cells/query on the main item paths of a converted scenario', async () => {
    const s = convertedScenario();
    harness = await attributeHarness(s.document, { values: new Map([[s.cubeId, s.values]]) });
    const h = harness;
    const structure = attributeStructureOf(s.document, s.cubeId);
    const { rowCount, weekCount, weekIds } = structure;
    const pathOf = (row: number): PathStep[] =>
      s.dimensions.map((dimension, d) =>
        step(
          dimension.mainItem.attributeId,
          dimension.mainItems.ids[
            structure.positions[row * structure.stride + d] as number
          ] as string,
        ),
      );
    const codesOf = (row: number): string[] =>
      s.dimensions.map(
        (dimension, d) =>
          dimension.mainItems.codes[
            structure.positions[row * structure.stride + d] as number
          ] as string,
      );

    // An edit of the override measure and a hold, through the API, on top of the stored values.
    const editRow = 5;
    const editWeek = 2;
    const editAt = editRow * weekCount + editWeek;
    const forecastStored = s.values.get(s.measureIds.FORECAST)?.[editAt] as number;
    const unitsStored = s.values.get(s.measureIds.UNITS)?.[editAt] as number;
    const shown = Number.isNaN(forecastStored) ? unitsStored : forecastStored;
    const edited = await h.app.inject({
      method: 'PATCH',
      url: '/api/cells',
      payload: {
        scenarioId: h.scenarioId,
        worksheetId: s.worksheetId,
        edits: [
          {
            path: pathOf(editRow),
            measureId: s.measureIds.FORECAST,
            periodId: weekIds[editWeek],
            value: 4321.5,
            expectedValue: Number.isNaN(shown) ? null : shown,
            reasonCode: 'TEST',
          },
        ],
      },
    });
    expect(edited.statusCode, edited.body).toBe(200);
    expect((edited.json() as CellEditResult).versions.scenario).toBeGreaterThan(0);
    const holdRow = rowCount - 1;
    const holdWeek = weekCount - 1;
    const held = await h.app.inject({
      method: 'POST',
      url: '/api/holds',
      payload: {
        scenarioId: h.scenarioId,
        worksheetId: s.worksheetId,
        cells: [
          { path: pathOf(holdRow), measureId: s.measureIds.FORECAST, periodId: weekIds[holdWeek] },
        ],
        held: true,
      },
    });
    expect(held.statusCode, held.body).toBe(200);
    expect((held.json() as HoldResult).versions.scenario).toBeGreaterThan(0);

    // The dump at the same version.
    const sinks = { values: new Lines(), holds: new Lines() };
    const result = await dumpScenario(h.registry, s.document, 'BASE', 'DEMAND', sinks);
    const time = s.document.dimensions.find((dimension) => dimension.kind === 'time');
    const weekCodes = weekIds.map((id) =>
      time?.kind === 'time' ? time.members.codes[time.members.ids.indexOf(id)] : id,
    );
    expect(sinks.values.lines[0]).toBe(
      ['scenario_code', 'measure_code', 'PRODUCT', 'LOCATION', ...weekCodes].join(','),
    );
    expect(sinks.holds.lines[0]).toBe(sinks.values.lines[0]);
    expect(result).toMatchObject({ cube: 'DEMAND', holdRows: 1, heldCells: 1 });
    const storedCells = [...s.values.values()].reduce(
      (sum, column) => sum + column.filter((value) => !Number.isNaN(value)).length,
      0,
    );
    expect(result.valueCells).toBe(storedCells + (Number.isNaN(forecastStored) ? 1 : 0));
    const values = dumpedRows(sinks.values.lines, s.dimensions.length);
    const holds = dumpedRows(sinks.holds.lines, s.dimensions.length);
    expect(values.size).toBe(result.valueRows);

    // Every cell of every intersection, as the API answers it on its main item path.
    const measures = Object.entries(s.measureIds);
    const response = await h.app.inject({
      method: 'POST',
      url: '/api/cells/query',
      payload: {
        scenarioId: h.scenarioId,
        worksheetId: s.worksheetId,
        rows: Array.from({ length: rowCount }, (_, row) => ({ path: pathOf(row) })),
        measureIds: measures.map(([, id]) => id),
        periodIds: weekIds,
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    const answer = response.json() as AttributeCellQueryResult;
    let compared = 0;
    for (let row = 0; row < rowCount; row += 1) {
      const codes = codesOf(row);
      measures.forEach(([code, id], m) => {
        const key = [code, ...codes].join('|');
        for (let week = 0; week < weekCount; week += 1) {
          const label = `${key} ${weekCodes[week] as string}`;
          const text = values.get(key)?.[week] ?? '';
          const dumped = text === '' ? null : Number(text);
          const queried = answer.values[row]?.[m]?.[week] ?? null;
          const flags = answer.cellFlags[row]?.[m]?.[week] ?? 0;
          if (id === s.measureIds.FORECAST) {
            // The dump writes the override; the API shows it, or the baseline where there is none.
            expect(dumped !== null, label).toBe((flags & 1) !== 0);
            if (dumped !== null) {
              expect(queried, label).toBe(dumped);
            }
          } else if (dumped === null) {
            expect(queried, label).toBeNull();
          } else {
            expect(queried, label).toBeCloseTo(dumped, 6);
          }
          expect(holds.get(key)?.[week] === '1', label).toBe((flags & 4) !== 0);
          compared += 1;
        }
      });
    }
    expect(compared).toBe(rowCount * weekCount * measures.length);
    expect(values.get(['FORECAST', ...codesOf(editRow)].join('|'))?.[editWeek]).toBe('4321.5');
  }, 60_000);

  it('writes only the header for a converted scenario with no values', async () => {
    const s = convertedScenario();
    harness = await attributeHarness(s.document);
    const sinks = { values: new Lines(), holds: new Lines() };
    const result = await dumpScenario(harness.registry, s.document, 'BASE', 'DEMAND', sinks);
    expect(result).toEqual({
      cube: 'DEMAND',
      valueRows: 0,
      valueCells: 0,
      holdRows: 0,
      heldCells: 0,
    });
    expect(sinks.values.lines).toHaveLength(1);
    expect(sinks.holds.lines).toEqual(sinks.values.lines);
    await expect(
      dumpScenario(harness.registry, s.document, 'NOPE', 'DEMAND', sinks),
    ).rejects.toThrow('unknown scenario "NOPE"');
    await expect(dumpScenario(harness.registry, s.document, 'BASE', 'NOPE', sinks)).rejects.toThrow(
      'unknown cube "NOPE"',
    );
  });
});

function weekCode(document: ModelDocument, id: string): string {
  const time = document.dimensions.find((dimension) => dimension.kind === 'time');
  return time?.members.codes[time.members.ids.indexOf(id)] as string;
}
