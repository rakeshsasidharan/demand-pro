import { once } from 'node:events';
import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cubeStructureOf, type CubeStructure } from '../cube';
import { parseCsvLine } from '../import/csv';
import { ImportError, IssueLog } from '../import/report';
import { tupleKey, type LoadedModel } from '../model_document/loaded_model';
import { ValueLineScanner } from './csv_scanner';
import { GrowableArray } from './growable';
import { forEachLine, withoutBom } from './line_reader';
import type { ValuesFileSource } from './values_source';

/** Where one scenario's lines are, as the byte ranges pass 2 reads again. */
export interface ByteRange {
  readonly start: number;
  readonly end: number;
}

/** Past this many ranges a scenario is interleaved with others and is spilled to `/tmp` (§15.3). */
export const MAX_RANGES_PER_SCENARIO = 64;

const KEY_COLUMNS = ['scenario_code', 'measure_code'] as const;
const DECIMAL_HINT = 'up to 12 whole digits and 6 decimals';

/** One scenario of the file after pass 1: where its lines are and what each line addresses. */
export interface ScenarioLines {
  /** The scenario code as the file writes it. */
  readonly code: string;
  /** The scenario's id in the model, which is its log's id. */
  readonly scenarioId: string;
  /** Byte ranges of the file; empty when the lines were spilled. */
  readonly ranges: readonly ByteRange[];
  /** The file holding this scenario's lines when they were interleaved with others. */
  readonly spillPath?: string;
  /** The row of the cube each line addresses, in line order. */
  readonly rows: Int32Array;
  /** The index (in `ValuesPlan.measureIds`) of each line's measure. */
  readonly measures: Uint16Array;
}

/** What pass 1 learned about a valid file: everything pass 2 needs without reading keys again. */
export interface ValuesPlan {
  readonly source: ValuesFileSource;
  readonly cubeId: string;
  readonly cubeCode: string;
  /** The model version the file was validated against. */
  readonly modelVersion: number;
  readonly structure: CubeStructure;
  /** The ids of the cube's measures, in the order lines refer to them. */
  readonly measureIds: readonly string[];
  /** For each cell column of the file, the week index of the cube it belongs to. */
  readonly weekOfColumn: Int32Array;
  /** 1 for the weeks that are closed (they are written like any other, and counted). */
  readonly closedWeeks: Uint8Array;
  /** The scenarios in the order they first appear in the file. */
  readonly scenarios: readonly ScenarioLines[];
  /** Number of key columns before the cells. */
  readonly keyCount: number;
  /** Removes the spill files. */
  dispose(): Promise<void>;
}

export interface ScanOutcome {
  readonly stats: Record<string, number>;
  /** Present when the file has no issue; the caller disposes it. */
  readonly plan?: ValuesPlan;
}

export interface ScanOptions {
  /** Where spill files go; default the system temp directory (`/tmp` on Lambda). */
  readonly spillDirectory?: string;
  readonly maxRanges?: number;
  /** Checked once per line; the scan stops with the signal's reason when aborted. */
  readonly signal?: AbortSignal;
  /**
   * Read the file as a holds file (#183): `1` marks a held cell, an empty cell leaves the hold as
   * it is. Only editable measures can be held, and a held cell must not be in a closed period.
   */
  readonly holds?: boolean;
}

/** Collects the issues of one check, so checks that run after each other can be merged as today. */
function collector(cap: number): IssueLog {
  return new IssueLog(cap);
}

/** Merges the checks of a phase into the report's log in order, each filling what is left of the cap. */
function mergeChecks(log: IssueLog, checks: readonly IssueLog[]): void {
  for (const check of checks) {
    log.addCounted(check.total, check.issues.slice(0, log.remaining));
  }
}

interface Spill {
  readonly path: string;
  readonly stream: WriteStream;
}

interface Mutable {
  readonly code: string;
  readonly scenarioId: string;
  ranges: ByteRange[];
  spill: Spill | undefined;
  readonly rows: GrowableArray<Int32Array>;
  readonly measures: GrowableArray<Uint16Array>;
}

function mapDimensionColumns(
  columns: readonly string[],
  offset: number,
  dimensionCodes: readonly string[],
): { order: number[] } | { error: string } {
  const present = columns.slice(offset, offset + dimensionCodes.length);
  const order = dimensionCodes.map((code) => present.indexOf(code));
  if (order.some((index) => index === -1) || present.length !== dimensionCodes.length) {
    return {
      error: `expected one column per cube dimension (${dimensionCodes.join(', ')}), found ${present.join(', ')}`,
    };
  }
  return { order };
}

/**
 * Pass 1 of a value import (design §15.3): streams the file once, checks every line against the
 * model document the way `validateValues` checks the staged rows, and records where each
 * scenario's lines are. The checks run in the order of the SQL based import, so the report
 * names the same issues: line format first, then the week columns, then unknown scenarios,
 * measures and members, then missing intersections and duplicate cells. The first group that
 * finds anything is the report; nothing is written.
 */
export async function scanValuesFile(
  model: LoadedModel,
  cubeCode: string,
  source: ValuesFileSource,
  log: IssueLog,
  options: ScanOptions = {},
): Promise<ScanOutcome> {
  const { document } = model;
  const cubeIndex = document.cubes.findIndex((cube) => cube.code === cubeCode);
  const cube = document.cubes[cubeIndex];
  if (cube === undefined) {
    throw new ImportError(`unknown cube "${cubeCode}"`);
  }
  const dimensionIndexes = cube.dimensionIds.map(
    (id) => model.dimensionIndexById.get(id) as number,
  );
  const dimensionCodes = dimensionIndexes.map(
    (index) => document.dimensions[index]?.code as string,
  );
  const timeIndex = document.dimensions.findIndex((dimension) => dimension.kind === 'time');
  const structure = cubeStructureOf(model, cubeIndex);
  const cubeMeasures = document.measures.filter((measure) => measure.cubeId === cube.id);
  const measureIndexByCode = new Map(cubeMeasures.map((measure, index) => [measure.code, index]));
  const measureCube = new Map(document.measures.map((measure) => [measure.code, measure.cubeId]));
  const scenarioByCode = new Map(document.scenarios.map((scenario) => [scenario.code, scenario]));
  const rowByCode = dimensionIndexes.map((index) => model.dimensions[index]?.rowByCode);
  const memberIds = dimensionIndexes.map((index) => document.dimensions[index]?.members.ids);
  const intersectionRows = model.intersectionRowByKey[cubeIndex] as ReadonlyMap<string, number>;
  const keyCount = KEY_COLUMNS.length + dimensionCodes.length;
  const file = source.name;
  const cap = log.cap;

  // Phase 1: the format of the header and of every line.
  const formatLog = collector(cap);
  // Phase 3: unknown scenarios, measures and members, in the order of the SQL checks.
  const scenarioCheck = collector(cap);
  const measureCheck = collector(cap);
  const memberCheck = collector(cap);
  // Phase 4: intersections that do not exist, and cells given twice.
  const intersectionCheck = collector(cap);
  const duplicateCheck = collector(cap);
  // Holds files only: markers other than 1, held cells of closed weeks, measures that cannot be held.
  const holdCheck = collector(cap);
  const holds = options.holds === true;

  let columns: string[] | undefined;
  let order: number[] = [];
  let weekCodes: string[] = [];
  let scanner: ValueLineScanner | undefined;
  let weekOfColumn = new Int32Array(0);
  /** False while the header is unusable: lines are then only checked for their format. */
  let usable = false;
  let headerSeen = false;
  let weeksValid = false;
  let rowsRead = 0;
  let row = 0;

  const lines = new Map<string, Mutable>();
  const sequence: Mutable[] = [];
  /** First line number of each (scenario, measure) cell of each row, to find duplicates. */
  const firstRow = new Map<string, Int32Array>();
  let current: { scenario: Mutable; start: number; end: number } | undefined;
  const maxRanges = options.maxRanges ?? MAX_RANGES_PER_SCENARIO;
  const spillDirectory = options.spillDirectory ?? tmpdir();
  let spillRoot: string | undefined;
  const spills: Spill[] = [];
  /** The first write error of a spill file; an unhandled 'error' event would end the process. */
  let spillFailure: Error | undefined;
  const checkSpill = (): void => {
    if (spillFailure !== undefined) {
      throw spillFailure;
    }
  };

  const closeCurrent = async (): Promise<void> => {
    if (current === undefined) {
      return;
    }
    const { scenario, start, end } = current;
    current = undefined;
    scenario.ranges.push({ start, end });
    if (scenario.ranges.length > maxRanges) {
      spillRoot ??= await mkdtemp(join(spillDirectory, 'demandpro-import-'));
      const path = join(spillRoot, `${String(sequence.indexOf(scenario))}.csv`);
      const stream = createWriteStream(path);
      stream.on('error', (error) => {
        spillFailure ??= error;
      });
      const spill = { path, stream };
      spills.push(spill);
      for (const range of scenario.ranges) {
        const input = await source.openRange(range.start, range.end);
        for await (const chunk of input as AsyncIterable<Buffer>) {
          if (!stream.write(chunk)) {
            await once(stream, 'drain');
          }
          checkSpill();
        }
      }
      scenario.ranges = [];
      scenario.spill = spill;
    }
  };

  const record = async (
    scenario: Mutable,
    text: string,
    start: number,
    end: number,
    rowIndex: number,
    measure: number,
  ): Promise<void> => {
    scenario.rows.push(rowIndex);
    scenario.measures.push(measure);
    if (scenario.spill !== undefined) {
      await closeCurrent();
      if (!scenario.spill.stream.write(`${text}\n`)) {
        await once(scenario.spill.stream, 'drain');
      }
      checkSpill();
    } else if (current?.scenario === scenario) {
      current.end = end;
    } else {
      await closeCurrent();
      current = { scenario, start, end };
    }
  };

  const checkHeader = (text: string): void => {
    let fields: string[];
    try {
      fields = parseCsvLine(withoutBom(text));
    } catch (error) {
      formatLog.add({
        file,
        row,
        reason: `bad header: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }
    const problem = headerProblem(fields);
    if (problem !== undefined) {
      formatLog.add({ file, row, reason: problem });
      return;
    }
    columns = fields;
    scanner = new ValueLineScanner(keyCount, fields.length - keyCount);
    usable = true;
    weeksValid = checkWeeks(row);
  };

  const headerProblem = (fields: string[]): string | undefined => {
    if (fields[0] !== KEY_COLUMNS[0] || fields[1] !== KEY_COLUMNS[1]) {
      return `expected the columns ${KEY_COLUMNS.join(', ')}, then ${dimensionCodes.join(', ')}, then one column per week`;
    }
    const mapped = mapDimensionColumns(fields, KEY_COLUMNS.length, dimensionCodes);
    if ('error' in mapped) {
      return mapped.error;
    }
    order = mapped.order;
    weekCodes = fields.slice(keyCount);
    if (weekCodes.length === 0) {
      return 'the file has no week columns';
    }
    const duplicate = weekCodes.find((code, index) => weekCodes.indexOf(code) !== index);
    if (duplicate !== undefined) {
      return `week column "${duplicate}" appears more than once`;
    }
    return undefined;
  };

  /** Resolves the week columns to weeks of the cube; the issues of a column that is none go to `weekLog`. */
  const weekLog = collector(cap);
  const closedWeeks = new Uint8Array(structure.weekCount);
  const checkWeeks = (headerRow: number): boolean => {
    const time = structure.time;
    const indexByCode = new Map(time.codes.map((code, index) => [code, index]));
    const timeRows = timeIndex === -1 ? undefined : model.dimensions[timeIndex]?.rowByCode;
    const statuses =
      timeIndex === -1 ? undefined : document.dimensions[timeIndex]?.members.statuses;
    weekOfColumn = new Int32Array(weekCodes.length).fill(-1);
    let valid = true;
    weekCodes.forEach((code, column) => {
      const member = indexByCode.get(code);
      if (member === undefined) {
        weekLog.add({
          file,
          row: headerRow,
          column: code,
          reason: `unknown period "${code}": it is not in the time dimension`,
        });
        valid = false;
      } else if (time.isLeaf[member] !== 1) {
        weekLog.add({
          file,
          row: headerRow,
          column: code,
          reason: `"${code}" is not a week: values are stored per week`,
        });
        valid = false;
      } else {
        const week = time.leafLo[member] as number;
        weekOfColumn[column] = week;
        const rowOfWeek = timeRows?.get(code);
        if (rowOfWeek !== undefined && statuses?.[rowOfWeek] === 'closed') {
          closedWeeks[week] = 1;
        }
      }
    });
    return valid;
  };

  const handle = (text: string, start: number, end: number): void | Promise<void> => {
    options.signal?.throwIfAborted();
    row += 1;
    if (!headerSeen) {
      if ((row === 1 ? withoutBom(text) : text).trim() === '') {
        return undefined;
      }
      headerSeen = true;
      checkHeader(text);
      return undefined;
    }
    if (!usable) {
      // A bad header ends the check of the file, as it does today.
      return undefined;
    }
    if (text.trim() === '') {
      if (current !== undefined) {
        current.end = end;
      }
      return undefined;
    }
    return handleRow(text, start, end);
  };

  const handleRow = (text: string, start: number, end: number): void | Promise<void> => {
    const line = scanner as ValueLineScanner;
    const expected = (columns as string[]).length;
    if (!line.scan(text, holds)) {
      formatLog.add({ file, row, reason: line.error as string });
      return closeCurrent();
    }
    if (line.fieldCount !== expected) {
      formatLog.add({
        file,
        row,
        reason: `expected ${expected} fields, found ${line.fieldCount}`,
      });
      return closeCurrent();
    }
    const { keys } = line;
    const scenarioCode = keys[0] as string;
    const measureCode = keys[1] as string;
    if (scenarioCode.trim() === '' || measureCode.trim() === '') {
      formatLog.add({ file, row, reason: 'scenario_code and measure_code are required' });
      return closeCurrent();
    }
    const empty = order.findIndex(
      (index) => (keys[KEY_COLUMNS.length + index] as string).trim() === '',
    );
    if (empty !== -1) {
      formatLog.add({ file, row, reason: `${dimensionCodes[empty] ?? 'member'} is empty` });
      return closeCurrent();
    }
    if (line.badCell !== -1) {
      formatLog.add({
        file,
        row,
        reason: `${weekCodes[line.badCell] ?? 'week'}: "${line.badText}" is not a decimal number (${DECIMAL_HINT})`,
      });
      return closeCurrent();
    }
    rowsRead += 1;
    if (!weeksValid) {
      return undefined;
    }
    if (holds) {
      checkMarkers(line.cells);
    }
    return resolve(text, start, end, scenarioCode, measureCode, keys);
  };

  /** A held cell is marked with 1, and is not in a closed period (D13). */
  const checkMarkers = (cells: ArrayLike<number>): void => {
    for (let column = 0; column < weekCodes.length; column += 1) {
      const value = cells[column] as number;
      if (value !== value) {
        continue;
      }
      if (value !== 1) {
        holdCheck.add({
          file,
          row,
          column: weekCodes[column] as string,
          reason: `a held cell is marked 1 and a cell that is left as it is is empty, found "${String(value)}"`,
        });
      } else if (closedWeeks[weekOfColumn[column] as number] === 1) {
        holdCheck.add({
          file,
          row,
          column: weekCodes[column] as string,
          reason: `${weekCodes[column] as string} is in a closed period: its cells cannot be held`,
        });
      }
    }
  };

  const resolve = (
    text: string,
    start: number,
    end: number,
    scenarioCode: string,
    measureCode: string,
    keys: readonly string[],
  ): void | Promise<void> => {
    let ok = true;
    const scenario = scenarioByCode.get(scenarioCode);
    if (scenario === undefined || scenario.status !== 'active') {
      scenarioCheck.add({
        file,
        row,
        column: 'scenario_code',
        reason:
          scenario === undefined
            ? `unknown scenario code "${scenarioCode}"`
            : `scenario "${scenarioCode}" is archived`,
      });
      ok = false;
    }
    const owner = measureCube.get(measureCode);
    const measure = measureIndexByCode.get(measureCode);
    if (owner === undefined || measure === undefined) {
      measureCheck.add({
        file,
        row,
        column: 'measure_code',
        reason:
          owner === undefined
            ? `unknown measure code "${measureCode}"`
            : `measure "${measureCode}" does not belong to cube "${cubeCode}"`,
      });
      ok = false;
    } else if (holds && cubeMeasures[measure]?.editable !== true) {
      holdCheck.add({
        file,
        row,
        column: 'measure_code',
        reason: `measure "${measureCode}" is read-only, so its cells cannot be held`,
      });
      ok = false;
    }
    const codes = new Array<string>(dimensionCodes.length);
    const ids = new Array<string>(dimensionCodes.length);
    for (let position = 0; position < dimensionCodes.length; position += 1) {
      const code = keys[KEY_COLUMNS.length + (order[position] as number)] as string;
      codes[position] = code;
      const memberRow = rowByCode[position]?.get(code);
      if (memberRow === undefined) {
        memberCheck.add({
          file,
          row,
          column: dimensionCodes[position] as string,
          reason: `unknown member code "${code}" in dimension "${dimensionCodes[position]}"`,
        });
        ok = false;
      } else {
        ids[position] = memberIds[position]?.[memberRow] as string;
      }
    }
    if (!ok || scenario === undefined || measure === undefined) {
      return closeCurrent();
    }
    const intersection = intersectionRows.get(tupleKey(ids));
    const structureRow =
      intersection === undefined
        ? undefined
        : structure.rowOf.get(cube.intersections.ids[intersection] as string);
    if (structureRow === undefined) {
      intersectionCheck.add({
        file,
        row,
        reason: `no intersection for (${codes.join(', ')}): import the intersections first`,
      });
      return closeCurrent();
    }
    const cellKey = `${scenario.code}\u0000${measure}`;
    let first = firstRow.get(cellKey);
    if (first === undefined) {
      first = new Int32Array(structure.rowCount);
      firstRow.set(cellKey, first);
    }
    const seen = first[structureRow] as number;
    if (seen !== 0) {
      duplicateCheck.add({ file, row, reason: `duplicate of row ${seen}` });
      return closeCurrent();
    }
    first[structureRow] = row;
    let mutable = lines.get(scenario.code);
    if (mutable === undefined) {
      mutable = {
        code: scenario.code,
        scenarioId: scenario.id,
        ranges: [],
        spill: undefined,
        rows: new GrowableArray((length) => new Int32Array(length)),
        measures: new GrowableArray((length) => new Uint16Array(length)),
      };
      lines.set(scenario.code, mutable);
      sequence.push(mutable);
    }
    return record(mutable, text, start, end, structureRow, measure);
  };

  const dispose = async (): Promise<void> => {
    for (const spill of spills) {
      spill.stream.destroy();
    }
    if (spillRoot !== undefined) {
      await rm(spillRoot, { recursive: true, force: true });
      spillRoot = undefined;
    }
  };

  try {
    if (source.bytes > 0) {
      await forEachLine(await source.openRange(0, source.bytes), 0, handle);
    }
    await closeCurrent();
    for (const spill of spills) {
      spill.stream.end();
      await once(spill.stream, 'finish');
      checkSpill();
    }
    if (!headerSeen) {
      formatLog.add({
        file,
        row: 0,
        reason: 'the file is empty: a header row is required',
      });
    }
  } catch (error) {
    await dispose();
    throw error;
  }

  const stats = { rows: rowsRead, weekColumns: weekCodes.length };
  // The groups of checks, in the order the SQL based import ran them: the first with issues is the report.
  const groups: IssueLog[][] = [
    [formatLog],
    [weekLog],
    [scenarioCheck, measureCheck, memberCheck],
    [intersectionCheck, duplicateCheck],
    [holdCheck],
  ];
  const failing = groups.find((group) => group.some((check) => check.hasIssues));
  if (failing !== undefined) {
    mergeChecks(log, failing);
    await dispose();
    return { stats };
  }
  const plan: ValuesPlan = {
    source,
    cubeId: cube.id,
    cubeCode,
    modelVersion: document.modelVersion,
    structure,
    measureIds: cubeMeasures.map((measure) => measure.id),
    weekOfColumn,
    closedWeeks,
    keyCount,
    scenarios: sequence.map((scenario) => ({
      code: scenario.code,
      scenarioId: scenario.scenarioId,
      ranges: scenario.ranges,
      ...(scenario.spill === undefined ? {} : { spillPath: scenario.spill.path }),
      rows: scenario.rows.finish(),
      measures: scenario.measures.finish(),
    })),
    dispose,
  };
  return { stats, plan };
}
