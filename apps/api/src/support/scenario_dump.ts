import type { AttributeLoadedCube } from '../attribute_cube/attribute_state';
import type { ScenarioAccess } from '../cells/scenario_registry';
import type { AttributeScenarioState, TreeScenarioState } from '../cube/scenario_cubes_machine';
import type { AnyModelDocument } from '../model_document/attribute_document';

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
 * One cube of one scenario as the writer walks it, whichever model it is on: the codes of the
 * header and of each intersection, and per measure the stored value and the hold of a cell.
 */
interface DumpSource {
  readonly dimensionCodes: readonly string[];
  readonly weekCodes: readonly string[];
  readonly rowCount: number;
  /** The member codes of an intersection: leaf codes (tree) or main item codes (attribute). */
  memberCodes(row: number): string[];
  /** The cube's measures, sorted by code. */
  readonly measures: readonly DumpMeasure[];
}

interface DumpMeasure {
  readonly code: string;
  /** The stored value of a cell, or null. */
  value(row: number, week: number): number | null;
  isHeld(row: number, week: number): boolean;
}

/**
 * Writes one scenario's values and holds of one cube as CSV in the import file format (design
 * §19.5): `scenario_code, measure_code`, one column per cube dimension (by code), then one
 * column per week (by code). A cell is empty when it holds no value. The values file imports
 * through the normal values import into another environment, and DuckDB reads it directly. The
 * holds file has the same layout with `1` in each held week; the holds import (#183) reads it
 * back.
 *
 * The scenario is read through the replica, as the API does, so the dump is exactly what a
 * request at the same log version would see. It reads either model (tech spec §4.6): on the tree
 * model an intersection is named by its leaf member codes, on the attribute model by its main
 * item codes, which the conversion carries over from the leaves, so the layout is the same.
 * Stored values are written: for an override measure that is the override (empty where a leaf
 * has none), for a baseline its imported value.
 *
 * `document` is the head model; it names the scenario. The cube and every code come from the
 * document the scenario is laid out on, which the replica keeps with its state.
 */
export async function dumpScenario(
  scenarios: ScenarioAccess,
  document: AnyModelDocument,
  scenarioCode: string,
  cubeCode: string,
  sinks: { readonly values: LineSink; readonly holds: LineSink },
): Promise<ScenarioDumpResult> {
  const scenario = document.scenarios.find((candidate) => candidate.code === scenarioCode);
  if (scenario === undefined) {
    throw new Error(`unknown scenario "${scenarioCode}"`);
  }
  if (!document.cubes.some((candidate) => candidate.code === cubeCode)) {
    throw new Error(`unknown cube "${cubeCode}"`);
  }
  return await scenarios.read(scenario.id, (view): ScenarioDumpResult => {
    const source =
      view.state.kind === 'tree'
        ? treeSource(view.state, scenarioCode, cubeCode)
        : attributeSource(view.state, scenarioCode, cubeCode);
    return { cube: cubeCode, ...writeDump(source, scenarioCode, sinks) };
  });
}

function writeDump(
  source: DumpSource,
  scenarioCode: string,
  sinks: { readonly values: LineSink; readonly holds: LineSink },
): Omit<ScenarioDumpResult, 'cube'> {
  const header = csvLine([
    'scenario_code',
    'measure_code',
    ...source.dimensionCodes,
    ...source.weekCodes,
  ]);
  sinks.values.write(header);
  sinks.holds.write(header);
  const weekCount = source.weekCodes.length;
  const result = { valueRows: 0, valueCells: 0, holdRows: 0, heldCells: 0 };
  for (const measure of source.measures) {
    for (let row = 0; row < source.rowCount; row += 1) {
      const values: string[] = [];
      const held: string[] = [];
      let anyValue = false;
      let anyHold = false;
      for (let week = 0; week < weekCount; week += 1) {
        const value = measure.value(row, week);
        if (value === null) {
          values.push('');
        } else {
          values.push(formatDumpNumber(value));
          anyValue = true;
          result.valueCells += 1;
        }
        if (measure.isHeld(row, week)) {
          held.push('1');
          anyHold = true;
          result.heldCells += 1;
        } else {
          held.push('');
        }
      }
      if (!anyValue && !anyHold) {
        continue;
      }
      const key = [scenarioCode, measure.code, ...source.memberCodes(row)];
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
  return result;
}

const byCode = (a: DumpMeasure, b: DumpMeasure): number => a.code.localeCompare(b.code);

function treeSource(state: TreeScenarioState, scenarioCode: string, cubeCode: string): DumpSource {
  const { document } = state.model;
  const cube = document.cubes.find((candidate) => candidate.code === cubeCode);
  const loaded = cube === undefined ? undefined : state.cubes.get(cube.id);
  if (cube === undefined || loaded === undefined) {
    throw new Error(`scenario "${scenarioCode}" has no cube "${cubeCode}"`);
  }
  const { structure } = loaded;
  return {
    dimensionCodes: cube.dimensionIds.map(
      (dimensionId) =>
        document.dimensions.find((candidate) => candidate.id === dimensionId)?.code ?? dimensionId,
    ),
    weekCodes: Array.from(
      { length: structure.weekCount },
      (_, week) => structure.time.codes[structure.time.leafMembers[week] as number] as string,
    ),
    rowCount: structure.rowCount,
    memberCodes: (row) =>
      structure.dimensions.map(
        (dimension, at) =>
          dimension.codes[
            dimension.leafMembers[
              structure.positions[row * structure.stride + at] as number
            ] as number
          ] as string,
      ),
    measures: loaded.measures
      .map((measure): DumpMeasure => ({
        code: loaded.measureCodes.get(measure.id) ?? measure.id,
        value: (row, week) => loaded.cube.baseValue(measure.id, row, week),
        isHeld: (row, week) => loaded.cube.isHeld(measure.id, row, week),
      }))
      .sort(byCode),
  };
}

function attributeSource(
  state: AttributeScenarioState,
  scenarioCode: string,
  cubeCode: string,
): DumpSource {
  const { document } = state;
  const cube = document.cubes.find((candidate) => candidate.code === cubeCode);
  const loaded = cube === undefined ? undefined : state.cubes.get(cube.id);
  if (loaded === undefined) {
    throw new Error(`scenario "${scenarioCode}" has no cube "${cubeCode}"`);
  }
  const { structure } = loaded;
  const heldCells = loaded.cube.heldCells();
  const dimensions = structure.dimensionIds.map((dimensionId) => {
    const dimension = document.dimensions.find((candidate) => candidate.id === dimensionId);
    if (dimension?.kind !== 'standard') {
      throw new Error(
        `cube "${cubeCode}" names "${dimensionId}", which is not a standard dimension`,
      );
    }
    return dimension;
  });
  const time = document.dimensions.find((dimension) => dimension.kind === 'time');
  const timeCodes = new Map(
    time?.kind === 'time' ? time.members.ids.map((id, at) => [id, time.members.codes[at]]) : [],
  );
  return {
    dimensionCodes: dimensions.map((dimension) => dimension.code),
    weekCodes: structure.weekIds.map((id) => timeCodes.get(id) ?? id),
    rowCount: structure.rowCount,
    memberCodes: (row) =>
      dimensions.map(
        (dimension, at) =>
          dimension.mainItems.codes[
            structure.positions[row * structure.stride + at] as number
          ] as string,
      ),
    measures: loaded.measures
      .map((measure) => attributeMeasure(loaded, measure.id, heldCells.get(measure.id) ?? []))
      .sort(byCode),
  };
}

/** A measure of an attribute cube, its held leaves as cell offsets. */
function attributeMeasure(
  loaded: AttributeLoadedCube,
  measureId: string,
  heldCells: readonly { readonly row: number; readonly week: number }[],
): DumpMeasure {
  const stored = loaded.cube.storedColumn(measureId);
  const { weekCount } = loaded.structure;
  const held = new Set(heldCells.map((cell) => cell.row * weekCount + cell.week));
  return {
    code: loaded.measureCodes.get(measureId) ?? measureId,
    value: (row, week) => {
      const value = stored[row * weekCount + week] as number;
      return Number.isNaN(value) ? null : value;
    },
    isHeld: (row, week) => held.has(row * weekCount + week),
  };
}
