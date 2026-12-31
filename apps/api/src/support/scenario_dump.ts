import type { LoadedCube } from '../cube/loaded_cube';
import type { ScenarioAccess } from '../cells/scenario_registry';
import type { LoadedModel } from '../model_document/loaded_model';

/**
 * Where the dump writes its lines. It is synchronous on purpose: the dump runs inside one read
 * of the replica, so every line comes from the same log version, and nothing can commit while it
 * waits for a stream.
 */
export interface LineSink {
  write(line: string): void;
}

/** What a dump wrote. */
export interface ScenarioDumpResult {
  readonly cube: string;
  /** Rows written to the values file: one per measure and intersection with a value. */
  readonly valueRows: number;
  /** Non-null cells written to the values file. */
  readonly valueCells: number;
  readonly holdRows: number;
  readonly heldCells: number;
}

/** A CSV cell: quoted when it holds a comma, a quote or a line break. */
export function csvCell(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * A value as the import reads it: at most 6 decimals (D1d) and no exponent, so that the file
 * imports back to the same number.
 */
export function formatDumpNumber(value: number): string {
  const text = value.toFixed(6);
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}

const csvLine = (cells: readonly string[]): string => cells.map(csvCell).join(',');

/**
 * Writes one scenario's values and holds of one cube as CSV in the import file format (design
 * §19.5): `scenario_code, measure_code`, one column per cube dimension (by code), then one
 * column per week. A cell is empty when it holds no value. The values file imports through the
 * normal values import into another environment, and DuckDB reads it directly. The holds file
 * has the same layout with `1` in each held week; the holds import (#183) reads it back.
 *
 * The scenario is read through the replica, as the API does, so the dump is exactly what a
 * request at the same log version would see. Stored values are written: for an override
 * measure that is the override (empty where a leaf has none), for a baseline its imported value.
 */
export async function dumpScenario(
  scenarios: ScenarioAccess,
  model: LoadedModel,
  scenarioCode: string,
  cubeCode: string,
  sinks: { readonly values: LineSink; readonly holds: LineSink },
): Promise<ScenarioDumpResult> {
  const { document } = model;
  const scenario = document.scenarios.find((candidate) => candidate.code === scenarioCode);
  if (scenario === undefined) {
    throw new Error(`unknown scenario "${scenarioCode}"`);
  }
  const cube = document.cubes.find((candidate) => candidate.code === cubeCode);
  if (cube === undefined) {
    throw new Error(`unknown cube "${cubeCode}"`);
  }
  return await scenarios.read(scenario.id, (view): ScenarioDumpResult => {
    if (view.state.kind !== 'tree') {
      throw new Error(
        `scenario "${scenarioCode}" is on the attribute model; the dump reads tree models only`,
      );
    }
    const loaded: LoadedCube | undefined = view.state.cubes.get(cube.id);
    if (loaded === undefined) {
      throw new Error(`scenario "${scenarioCode}" has no cube "${cubeCode}"`);
    }
    const { structure } = loaded;
    const weeks = Array.from(
      { length: structure.weekCount },
      (_, week) => structure.time.codes[structure.time.leafMembers[week] as number] as string,
    );
    const dimensionCodes = cube.dimensionIds.map((dimensionId) => {
      const dimension = document.dimensions.find((candidate) => candidate.id === dimensionId);
      return dimension?.code ?? dimensionId;
    });
    const header = csvLine(['scenario_code', 'measure_code', ...dimensionCodes, ...weeks]);
    sinks.values.write(header);
    sinks.holds.write(header);
    const memberCodes = (row: number): string[] =>
      structure.dimensions.map(
        (dimension, at) =>
          dimension.codes[
            dimension.leafMembers[
              structure.positions[row * structure.stride + at] as number
            ] as number
          ] as string,
      );
    const result = { valueRows: 0, valueCells: 0, holdRows: 0, heldCells: 0 };
    const measures = [...loaded.measures].sort((a, b) =>
      (loaded.measureCodes.get(a.id) ?? '').localeCompare(loaded.measureCodes.get(b.id) ?? ''),
    );
    for (const measure of measures) {
      const measureCode = loaded.measureCodes.get(measure.id) ?? measure.id;
      for (let row = 0; row < structure.rowCount; row += 1) {
        const values: string[] = [];
        const held: string[] = [];
        let anyValue = false;
        let anyHold = false;
        for (let week = 0; week < structure.weekCount; week += 1) {
          const value = loaded.cube.baseValue(measure.id, row, week);
          if (value === null) {
            values.push('');
          } else {
            values.push(formatDumpNumber(value));
            anyValue = true;
            result.valueCells += 1;
          }
          if (loaded.cube.isHeld(measure.id, row, week)) {
            held.push('1');
            anyHold = true;
            result.heldCells += 1;
          } else {
            held.push('');
          }
        }
        const key = [scenarioCode, measureCode, ...memberCodes(row)];
        if (anyValue) {
          sinks.values.write(csvLine([...key, ...values]));
          result.valueRows += 1;
        }
        if (anyHold) {
          sinks.holds.write(csvLine([...key, ...held]));
          result.holdRows += 1;
        }
      }
    }
    return { cube: cubeCode, ...result };
  });
}
