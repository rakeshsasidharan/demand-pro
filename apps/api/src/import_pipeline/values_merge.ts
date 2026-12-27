import { createReadStream } from 'node:fs';
import type { HoldChange, ScenarioCubesMachine, ScenarioCubesState } from '../cube';
import { Bitmap } from './growable';
import { ValueLineScanner } from './csv_scanner';
import { forEachLine } from './line_reader';
import type { ScenarioLines, ValuesPlan } from './values_scan';

/** One measure of a scenario as the file sets it: dense values plus the cells the file sets. */
export interface MeasureCells {
  /** One value per cell (`row × weeks + week`); only the cells in `set` are the file's. */
  readonly values: Float64Array;
  readonly set: Bitmap;
}

/** What pass 2 read for one scenario. */
export interface FileCells {
  /** By index into `ValuesPlan.measureIds`. */
  readonly measures: Map<number, MeasureCells>;
  /** Cells the file gives a value (the empty cells carry no data). */
  readonly cellsInFile: number;
}

/** The file is not the one pass 1 read: its lines no longer match what pass 1 recorded. */
export class ImportFileChangedError extends Error {
  public constructor(file: string) {
    super(`${file} changed while it was being imported`);
    this.name = 'ImportFileChangedError';
  }
}

/** The scenario's layout is not the one the file was checked against: the model changed meanwhile. */
export class ImportModelChangedError extends Error {
  public constructor() {
    super('the model changed while the import was running');
    this.name = 'ImportModelChangedError';
  }
}

/**
 * Pass 2 for one scenario (design §15.3): reads its byte ranges (or its spill file) again and
 * parses them into one dense `Float64Array` per measure plus a bitmap of the cells the file
 * sets. Pass 1 already resolved every line to a row and a measure, so only the cells are read.
 */
export async function readScenarioCells(
  plan: ValuesPlan,
  scenario: ScenarioLines,
  signal?: AbortSignal,
): Promise<FileCells> {
  const { structure, weekOfColumn } = plan;
  const cellCount = weekOfColumn.length;
  const weekCount = structure.weekCount;
  const size = structure.rowCount * weekCount;
  const scanner = new ValueLineScanner(plan.keyCount, cellCount);
  scanner.captureKeys = false;
  const measures = new Map<number, MeasureCells>();
  let line = 0;
  let cellsInFile = 0;
  const file = plan.source.name;

  const onLine = (text: string): void => {
    if (text.trim() === '') {
      return;
    }
    signal?.throwIfAborted();
    if (line >= scenario.rows.length) {
      throw new ImportFileChangedError(file);
    }
    if (
      !scanner.scan(text, true) ||
      scanner.badCell !== -1 ||
      scanner.fieldCount !== plan.keyCount + cellCount
    ) {
      throw new ImportFileChangedError(file);
    }
    const measure = scenario.measures[line] as number;
    let target = measures.get(measure);
    if (target === undefined) {
      target = { values: new Float64Array(size), set: new Bitmap(size) };
      measures.set(measure, target);
    }
    const base = (scenario.rows[line] as number) * weekCount;
    const { cells } = scanner;
    const { values, set } = target;
    for (let column = 0; column < cellCount; column += 1) {
      const value = cells[column] as number;
      if (value === value) {
        const index = base + (weekOfColumn[column] as number);
        values[index] = value;
        set.set(index);
        cellsInFile += 1;
      }
    }
    line += 1;
  };

  if (scenario.spillPath !== undefined) {
    await forEachLine(createReadStream(scenario.spillPath), 0, onLine);
  } else {
    for (const range of scenario.ranges) {
      await forEachLine(await plan.source.openRange(range.start, range.end), range.start, onLine);
    }
  }
  if (line !== scenario.rows.length) {
    throw new ImportFileChangedError(file);
  }
  return { measures, cellsInFile };
}

export interface MergeResult {
  /** The cell counts of the scenario, as the report sums them. */
  readonly stats: Record<string, number>;
  /** The new base. Absent when the file changes nothing in the scenario. */
  readonly base?: Uint8Array;
}

const WORD = 32;

/**
 * Merges the file's cells into the scenario's current values, one measure at a time (design
 * §15.3): every cell the file does not set takes the current value, so the file's array becomes
 * the measure's new column without a third copy. The cells the file sets keep the file's value,
 * as if the import had come after any edit that landed meanwhile: running the merge again on a
 * newer state (a lost race) only refreshes the other cells. Returns the encoded base, or none
 * when no cell would change, so a repeated import writes nothing.
 */
export function mergeScenario(
  state: ScenarioCubesState,
  plan: ValuesPlan,
  file: FileCells,
  machine: ScenarioCubesMachine,
): MergeResult {
  const loaded = state.cubes.get(plan.cubeId);
  const { structure } = plan;
  const size = structure.rowCount * structure.weekCount;
  if (
    loaded === undefined ||
    loaded.structure.rowCount !== structure.rowCount ||
    loaded.structure.weekCount !== structure.weekCount
  ) {
    throw new ImportModelChangedError();
  }
  let created = 0;
  let updated = 0;
  let closed = 0;
  const values = new Map(loaded.values);
  for (const [measure, cells] of file.measures) {
    const measureId = plan.measureIds[measure] as string;
    const current = loaded.values.get(measureId);
    if (current === undefined) {
      throw new ImportModelChangedError();
    }
    const { values: merged, set } = cells;
    for (let word = 0; word < set.words.length; word += 1) {
      const bits = set.words[word] as number;
      const first = word * WORD;
      const last = Math.min(first + WORD, size);
      if (bits === 0) {
        merged.set(current.subarray(first, last), first);
        continue;
      }
      for (let index = first; index < last; index += 1) {
        if (((bits >>> (index - first)) & 1) === 0) {
          merged[index] = current[index] as number;
          continue;
        }
        const before = current[index] as number;
        if (before === merged[index]) {
          continue;
        }
        if (before === before) {
          updated += 1;
        } else {
          created += 1;
        }
        if (plan.closedWeeks[index % structure.weekCount] === 1) {
          closed += 1;
        }
      }
    }
    values.set(measureId, merged);
  }
  const changed = created + updated;
  const stats = {
    cellsInFile: file.cellsInFile,
    cellsCreated: created,
    cellsUpdated: updated,
    cellsUnchanged: file.cellsInFile - changed,
    closedPeriodCellsWritten: closed,
  };
  if (changed === 0) {
    return { stats };
  }
  const cubes = new Map(state.cubes);
  cubes.set(plan.cubeId, { ...loaded, values });
  return { stats, base: machine.encode({ ...state, cubes }) };
}

/**
 * Merges a holds file into the scenario (#183): every cell the file marks becomes held, every
 * other cell keeps its hold as it is. Returns the encoded base, or none when every marked cell is
 * already held, so a repeated import writes nothing. The cube is the replica's own, so the holds
 * are applied only for the encode and taken back before the plan returns.
 */
export function mergeHolds(
  state: ScenarioCubesState,
  plan: ValuesPlan,
  file: FileCells,
  machine: ScenarioCubesMachine,
): MergeResult {
  const loaded = state.cubes.get(plan.cubeId);
  const { structure } = plan;
  const { weekCount } = structure;
  if (
    loaded === undefined ||
    loaded.structure.rowCount !== structure.rowCount ||
    loaded.structure.weekCount !== weekCount
  ) {
    throw new ImportModelChangedError();
  }
  const added: HoldChange[] = [];
  for (const [measure, cells] of file.measures) {
    const measureId = plan.measureIds[measure] as string;
    if (!loaded.values.has(measureId)) {
      throw new ImportModelChangedError();
    }
    const { set } = cells;
    for (let word = 0; word < set.words.length; word += 1) {
      const bits = set.words[word] as number;
      if (bits === 0) {
        continue;
      }
      for (let bit = 0; bit < WORD; bit += 1) {
        if (((bits >>> bit) & 1) === 0) {
          continue;
        }
        const index = word * WORD + bit;
        const row = Math.floor(index / weekCount);
        const week = index % weekCount;
        if (!loaded.cube.isHeld(measureId, row, week)) {
          added.push({ measureId, row, week, held: true });
        }
      }
    }
  }
  const stats = {
    cellsInFile: file.cellsInFile,
    holdsCreated: added.length,
    holdsUnchanged: file.cellsInFile - added.length,
  };
  if (added.length === 0) {
    return { stats };
  }
  loaded.cube.applyHoldChanges(added);
  try {
    return { stats, base: machine.encode(state) };
  } finally {
    loaded.cube.applyHoldChanges(added.map((change) => ({ ...change, held: false })));
  }
}
