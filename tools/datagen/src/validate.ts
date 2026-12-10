import { generateTimeMembers } from '@demandpro/calendar';
import {
  AggregationSchema,
  createMeasureDefinitionSchema,
  MAX_DIMENSION_LEVELS,
  MeasureValidationSchema,
  NumberFormatSchema,
  SpreadFallbackSchema,
  TimeConfigurationSchema,
} from '@demandpro/domain';
import { createReadStream } from 'node:fs';
import { access } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { TIME_DIMENSION_CODE } from './config';
import { parseCsvLine } from './csv';
import { DIMENSION_CODE_SEPARATOR, FILES, HEADERS, VALUES_KEY_COLUMNS } from './formats';
import type { MemorySink } from './sink';

/** Reads the lines of a fixture file. Files never contain line breaks inside a field. */
export interface FixtureReader {
  exists(file: string): Promise<boolean>;
  lines(file: string): AsyncIterable<string>;
}

export class DirectoryReader implements FixtureReader {
  public constructor(private readonly directory: string) {}

  public async exists(file: string): Promise<boolean> {
    try {
      await access(join(this.directory, file));
      return true;
    } catch {
      return false;
    }
  }

  public lines(file: string): AsyncIterable<string> {
    const stream = createReadStream(join(this.directory, file), { encoding: 'utf8' });
    return createInterface({ input: stream, crlfDelay: Infinity });
  }
}

export class MemoryReader implements FixtureReader {
  public constructor(private readonly sink: MemorySink) {}

  public exists(file: string): Promise<boolean> {
    return Promise.resolve(this.sink.files.has(file));
  }

  public async *lines(file: string): AsyncIterable<string> {
    const text = this.sink.text(file);
    for (const line of text.split('\n')) {
      yield line;
    }
    await Promise.resolve();
  }
}

export interface FixtureIssue {
  readonly file: string;
  /** 1-based line number (the header is line 1); 0 for a whole-file problem. */
  readonly line: number;
  readonly message: string;
}

export interface FixtureValidation {
  readonly ok: boolean;
  /** At most `maxIssues` are kept. */
  readonly issues: readonly FixtureIssue[];
  readonly truncated: boolean;
  readonly stats: {
    readonly dimensions: number;
    readonly members: number;
    readonly intersections: number;
    readonly valueRows: number;
  };
}

interface Table {
  readonly header: string[];
  readonly rows: Array<{ line: number; fields: string[] }>;
}

class Collector {
  public readonly issues: FixtureIssue[] = [];
  public truncated = false;

  public constructor(private readonly max: number) {}

  public add(file: string, line: number, message: string): void {
    if (this.issues.length >= this.max) {
      this.truncated = true;
      return;
    }
    this.issues.push({ file, line, message });
  }
}

async function readTable(
  reader: FixtureReader,
  file: string,
  expectedHeader: readonly string[] | undefined,
  out: Collector,
): Promise<Table | undefined> {
  if (!(await reader.exists(file))) {
    out.add(file, 0, 'file is missing');
    return undefined;
  }
  const rows: Table['rows'] = [];
  let header: string[] | undefined;
  let lineNumber = 0;
  let width = 0;
  for await (const line of reader.lines(file)) {
    lineNumber += 1;
    if (line === '' && header !== undefined) {
      continue; // trailing newline
    }
    let fields: string[];
    try {
      fields = parseCsvLine(line);
    } catch (error) {
      out.add(file, lineNumber, (error as Error).message);
      continue;
    }
    if (header === undefined) {
      header = fields;
      width = fields.length;
      if (expectedHeader !== undefined && fields.join(',') !== expectedHeader.join(',')) {
        out.add(file, 1, `header must be "${expectedHeader.join(',')}"`);
        return undefined;
      }
      continue;
    }
    if (fields.length !== width) {
      out.add(file, lineNumber, `expected ${width} fields but found ${fields.length}`);
      continue;
    }
    rows.push({ line: lineNumber, fields });
  }
  if (header === undefined) {
    out.add(file, 0, 'file is empty');
    return undefined;
  }
  return { header, rows };
}

const NUMBER = /^-?\d+(\.\d+)?$/;
const INTEGER = /^\d+$/;

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

interface Level {
  readonly depth: number;
  readonly name: string;
}
interface MemberInfo {
  readonly depth: number;
  readonly parent: string;
  readonly line: number;
  isLeaf: boolean;
}

/**
 * Checks a fixture against the rules the importer applies (tech spec §5): orphan parents,
 * cycles, level and depth consistency, intersections that point to non-leaf or unknown
 * members, and unknown codes anywhere. Value files are streamed, so a 50k fixture needs no
 * more memory than its intersections.
 */
export async function validateFixture(
  reader: FixtureReader,
  options: { maxIssues?: number } = {},
): Promise<FixtureValidation> {
  const out = new Collector(options.maxIssues ?? 100);
  const stats = { dimensions: 0, members: 0, intersections: 0, valueRows: 0 };

  // --- Dimensions and levels --------------------------------------------------------------
  const dimensionTable = await readTable(reader, FILES.dimensions, HEADERS.dimensions, out);
  const levelTable = await readTable(reader, FILES.levels, HEADERS.levels, out);
  const memberTable = await readTable(reader, FILES.members, HEADERS.members, out);
  const timeTable = await readTable(reader, FILES.time, HEADERS.time, out);
  const scenarioTable = await readTable(reader, FILES.scenarios, HEADERS.scenarios, out);
  const cubeTable = await readTable(reader, FILES.cubes, HEADERS.cubes, out);
  const measureTable = await readTable(reader, FILES.measures, HEADERS.measures, out);
  if (
    !dimensionTable ||
    !levelTable ||
    !memberTable ||
    !timeTable ||
    !scenarioTable ||
    !cubeTable ||
    !measureTable
  ) {
    return { ok: false, issues: out.issues, truncated: out.truncated, stats };
  }

  const dimensions = new Set<string>();
  for (const { line, fields } of dimensionTable.rows) {
    const [code = '', name = ''] = fields;
    if (code === '' || name === '') {
      out.add(FILES.dimensions, line, 'code and name are required');
    } else if (code === TIME_DIMENSION_CODE) {
      out.add(
        FILES.dimensions,
        line,
        `"${TIME_DIMENSION_CODE}" is reserved for the time dimension`,
      );
    } else if (dimensions.has(code)) {
      out.add(FILES.dimensions, line, `duplicate dimension code "${code}"`);
    }
    dimensions.add(code);
  }
  stats.dimensions = dimensions.size;

  const levels = new Map<string, Level[]>();
  for (const { line, fields } of levelTable.rows) {
    const [dimension = '', depth = '', name = ''] = fields;
    if (!dimensions.has(dimension)) {
      out.add(FILES.levels, line, `unknown dimension "${dimension}"`);
      continue;
    }
    if (!INTEGER.test(depth) || name === '') {
      out.add(FILES.levels, line, 'depth must be a whole number and name is required');
      continue;
    }
    const list = levels.get(dimension) ?? [];
    list.push({ depth: Number(depth), name });
    levels.set(dimension, list);
  }
  for (const dimension of dimensions) {
    const list = levels.get(dimension) ?? [];
    if (list.length < 1 || list.length > MAX_DIMENSION_LEVELS) {
      out.add(
        FILES.levels,
        0,
        `dimension "${dimension}" must have between 1 and ${MAX_DIMENSION_LEVELS} levels`,
      );
    }
    if (list.some((level, index) => level.depth !== index)) {
      out.add(FILES.levels, 0, `levels of "${dimension}" must have depths 0, 1, 2, ... in order`);
    }
  }

  // --- Members --------------------------------------------------------------------------------
  const members = new Map<string, Map<string, MemberInfo>>();
  for (const dimension of dimensions) {
    members.set(dimension, new Map());
  }
  for (const { line, fields } of memberTable.rows) {
    const [
      dimension = '',
      code = '',
      name = '',
      parent = '',
      depth = '',
      sortOrder = '',
      attributes = '',
    ] = fields;
    const dimensionMembers = members.get(dimension);
    if (dimensionMembers === undefined) {
      out.add(FILES.members, line, `unknown dimension "${dimension}"`);
      continue;
    }
    if (code === '' || name === '' || code === 'ALL') {
      out.add(FILES.members, line, 'code and name are required, and "ALL" is the system root');
      continue;
    }
    if (dimensionMembers.has(code)) {
      out.add(FILES.members, line, `duplicate member code "${code}" in ${dimension}`);
      continue;
    }
    if (!INTEGER.test(depth) || Number(depth) >= (levels.get(dimension)?.length ?? 0)) {
      out.add(FILES.members, line, `depth "${depth}" is not a level of ${dimension}`);
      continue;
    }
    if (!/^-?\d+$/.test(sortOrder)) {
      out.add(FILES.members, line, 'sort_order must be a whole number');
    }
    if (attributes !== '') {
      const parsed = parseJsonObject(attributes);
      const scalar =
        parsed !== undefined &&
        Object.values(parsed).every(
          (value) => value === null || ['string', 'number', 'boolean'].includes(typeof value),
        );
      if (!scalar) {
        out.add(FILES.members, line, 'attributes must be a JSON object of scalar values');
      }
    }
    dimensionMembers.set(code, { depth: Number(depth), parent, line, isLeaf: true });
    stats.members += 1;
  }
  for (const [dimension, dimensionMembers] of members) {
    for (const [code, info] of dimensionMembers) {
      if (info.parent === '') {
        if (info.depth !== 0) {
          out.add(
            FILES.members,
            info.line,
            `"${code}" is a child of the root but has depth ${info.depth}`,
          );
        }
        continue;
      }
      const parent = dimensionMembers.get(info.parent);
      if (parent === undefined) {
        out.add(
          FILES.members,
          info.line,
          `orphan: parent "${info.parent}" of "${code}" does not exist in ${dimension}`,
        );
        continue;
      }
      parent.isLeaf = false;
      if (info.depth !== parent.depth + 1) {
        out.add(
          FILES.members,
          info.line,
          `"${code}" has depth ${info.depth} but its parent "${info.parent}" has depth ${parent.depth}`,
        );
      }
    }
    // Cycles: depth must grow along every parent link, so a cycle shows as a failed walk.
    for (const [code, info] of dimensionMembers) {
      let steps = 0;
      let cursor: MemberInfo | undefined = info;
      while (cursor !== undefined && cursor.parent !== '' && steps <= dimensionMembers.size) {
        cursor = dimensionMembers.get(cursor.parent);
        steps += 1;
      }
      if (steps > dimensionMembers.size) {
        out.add(FILES.members, info.line, `cycle: "${code}" is its own ancestor`);
      }
    }
  }

  // --- Time ------------------------------------------------------------------------------------
  let weekCodes: string[] = [];
  const timeRow = timeTable.rows[0];
  if (timeTable.rows.length !== 1 || timeRow === undefined) {
    out.add(FILES.time, 0, 'exactly one time configuration row is required');
  } else {
    const [
      type = '',
      weekStart = '',
      startYear = '',
      endYear = '',
      fiscalMonth = '',
      fiscalWeekday = '',
      closed = '',
    ] = timeRow.fields;
    const parsed = TimeConfigurationSchema.safeParse({
      type,
      weekStartDay: Number(weekStart),
      horizonStartYear: Number(startYear),
      horizonEndYear: Number(endYear),
      ...(fiscalMonth === ''
        ? {}
        : { fiscalYearStart: { month: Number(fiscalMonth), weekday: Number(fiscalWeekday) } }),
      ...(closed === '' ? {} : { closedThrough: closed }),
    });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        out.add(FILES.time, timeRow.line, `${issue.path.join('.')}: ${issue.message}`);
      }
    } else {
      const generated = generateTimeMembers(parsed.data).filter(
        (member) => member.level === 'week',
      );
      weekCodes = generated.map((member) => member.code);
    }
  }

  // --- Scenarios, cubes, measures ----------------------------------------------------------
  const scenarios = new Set<string>();
  let defaults = 0;
  for (const { line, fields } of scenarioTable.rows) {
    const [code = '', name = '', isDefault = ''] = fields;
    if (code === '' || name === '' || !['true', 'false'].includes(isDefault)) {
      out.add(FILES.scenarios, line, 'code, name and is_default (true or false) are required');
      continue;
    }
    if (scenarios.has(code)) {
      out.add(FILES.scenarios, line, `duplicate scenario code "${code}"`);
    }
    scenarios.add(code);
    defaults += isDefault === 'true' ? 1 : 0;
  }
  if (defaults !== 1) {
    out.add(FILES.scenarios, 0, 'exactly one scenario must be the default');
  }

  const cubes = new Map<string, string[]>();
  for (const { line, fields } of cubeTable.rows) {
    const [code = '', name = '', dimensionCodes = ''] = fields;
    const cubeDimensions = dimensionCodes.split(DIMENSION_CODE_SEPARATOR).filter(Boolean);
    if (code === '' || name === '' || cubeDimensions.length === 0) {
      out.add(FILES.cubes, line, 'code, name and at least one dimension are required');
      continue;
    }
    if (cubes.has(code)) {
      out.add(FILES.cubes, line, `duplicate cube code "${code}"`);
    }
    for (const dimension of cubeDimensions) {
      if (!dimensions.has(dimension)) {
        out.add(FILES.cubes, line, `unknown dimension "${dimension}"`);
      }
    }
    if (new Set(cubeDimensions).size !== cubeDimensions.length) {
      out.add(FILES.cubes, line, 'a dimension is listed more than once');
    }
    cubes.set(code, cubeDimensions);
  }

  interface MeasureInfo {
    readonly cube: string;
    readonly decimals: number;
    readonly min: number | undefined;
    readonly max: number | undefined;
    readonly integer: boolean;
  }
  const measures = new Map<string, MeasureInfo>();
  const cubeMeasureCodes = new Map<string, string[]>();
  for (const { fields } of measureTable.rows) {
    const [cube = '', code = ''] = fields;
    cubeMeasureCodes.set(cube, [...(cubeMeasureCodes.get(cube) ?? []), code]);
  }
  for (const { line, fields } of measureTable.rows) {
    const [
      cube = '',
      code = '',
      name = '',
      order = '',
      aggregationText = '',
      editable = '',
      fallback = '',
      validationText = '',
      formatText = '',
    ] = fields;
    if (!cubes.has(cube)) {
      out.add(FILES.measures, line, `unknown cube "${cube}"`);
      continue;
    }
    if (code === '' || name === '' || measures.has(code)) {
      out.add(FILES.measures, line, 'measure code and name are required, and codes must be unique');
      continue;
    }
    const aggregation = AggregationSchema.safeParse(parseJsonObject(aggregationText));
    const format = NumberFormatSchema.safeParse(parseJsonObject(formatText));
    const validation =
      validationText === ''
        ? { success: true as const, data: undefined }
        : MeasureValidationSchema.safeParse(parseJsonObject(validationText));
    const fallbackOk = SpreadFallbackSchema.safeParse(fallback).success;
    if (
      !aggregation.success ||
      !format.success ||
      !validation.success ||
      !fallbackOk ||
      !['true', 'false'].includes(editable) ||
      !INTEGER.test(order)
    ) {
      out.add(
        FILES.measures,
        line,
        'aggregation, number_format, validation, spread_fallback, editable or display_order is invalid',
      );
      continue;
    }
    const cubeDimensions = cubes.get(cube) ?? [];
    const check = createMeasureDefinitionSchema({
      cube: { id: cube, dimensionIds: cubeDimensions },
      timeDimensionId: TIME_DIMENSION_CODE,
      cubeMeasureIds: cubeMeasureCodes.get(cube) ?? [],
    }).safeParse({
      id: code,
      code,
      name,
      cubeId: cube,
      displayOrder: Number(order),
      aggregation: aggregation.data,
      editable: editable === 'true',
      spreadFallback: fallback,
      ...(validation.data === undefined ? {} : { validation: validation.data }),
      numberFormat: format.data,
    });
    if (!check.success) {
      for (const issue of check.error.issues) {
        out.add(FILES.measures, line, `${issue.path.join('.')}: ${issue.message}`);
      }
    }
    measures.set(code, {
      cube,
      decimals: format.data.decimals,
      min: validation.data?.min,
      max: validation.data?.max,
      integer: validation.data?.integer === true,
    });
  }

  // --- Intersections and values -------------------------------------------------------------
  for (const [cube, cubeDimensions] of cubes) {
    const intersectionFile = FILES.intersections(cube);
    const table = await readTable(reader, intersectionFile, cubeDimensions, out);
    const known = new Set<string>();
    if (table !== undefined) {
      for (const { line, fields } of table.rows) {
        let valid = true;
        fields.forEach((code, position) => {
          const dimension = cubeDimensions[position] ?? '';
          const member = members.get(dimension)?.get(code);
          if (member === undefined) {
            out.add(intersectionFile, line, `unknown member "${code}" in ${dimension}`);
            valid = false;
          } else if (!member.isLeaf) {
            out.add(intersectionFile, line, `member "${code}" of ${dimension} is not a leaf`);
            valid = false;
          }
        });
        const key = fields.join(DIMENSION_CODE_SEPARATOR);
        if (known.has(key)) {
          out.add(intersectionFile, line, `duplicate intersection ${key}`);
        } else if (valid) {
          known.add(key);
        }
      }
      stats.intersections += known.size;
    }

    const valuesFile = FILES.values(cube);
    if (!(await reader.exists(valuesFile))) {
      continue; // value files are optional (includeValues: false)
    }
    const expectedHeader = [...VALUES_KEY_COLUMNS, ...cubeDimensions, ...weekCodes];
    const seen = new Set<string>();
    let lineNumber = 0;
    for await (const text of reader.lines(valuesFile)) {
      lineNumber += 1;
      if (lineNumber === 1) {
        if (text !== expectedHeader.join(',')) {
          out.add(
            valuesFile,
            1,
            'header must be scenario_code, measure_code, the cube dimensions, then every week of the horizon in order',
          );
          break;
        }
        continue;
      }
      if (text === '') {
        continue;
      }
      const fields = text.split(','); // values files hold codes and numbers only
      const [scenario = '', measureCode = ''] = fields;
      const keyStart = VALUES_KEY_COLUMNS.length;
      const keys = fields.slice(keyStart, keyStart + cubeDimensions.length);
      const cells = fields.slice(keyStart + cubeDimensions.length);
      stats.valueRows += 1;
      if (fields.length !== expectedHeader.length) {
        out.add(
          valuesFile,
          lineNumber,
          `expected ${expectedHeader.length} fields but found ${fields.length}`,
        );
        continue;
      }
      const measure = measures.get(measureCode);
      if (!scenarios.has(scenario)) {
        out.add(valuesFile, lineNumber, `unknown scenario "${scenario}"`);
      }
      if (measure === undefined || measure.cube !== cube) {
        out.add(valuesFile, lineNumber, `measure "${measureCode}" does not belong to cube ${cube}`);
        continue;
      }
      if (!known.has(keys.join(DIMENSION_CODE_SEPARATOR))) {
        out.add(
          valuesFile,
          lineNumber,
          `no such intersection ${keys.join(DIMENSION_CODE_SEPARATOR)}`,
        );
      }
      const identity = `${scenario},${measureCode},${keys.join(DIMENSION_CODE_SEPARATOR)}`;
      if (seen.has(identity)) {
        out.add(valuesFile, lineNumber, `duplicate row for ${identity}`);
      }
      seen.add(identity);
      for (let week = 0; week < cells.length; week += 1) {
        const cell = cells[week] ?? '';
        if (cell === '') {
          continue;
        }
        const value = Number(cell);
        if (!NUMBER.test(cell) || !Number.isFinite(value)) {
          out.add(valuesFile, lineNumber, `${weekCodes[week]}: "${cell}" is not a number`);
        } else if (
          (measure.min !== undefined && value < measure.min) ||
          (measure.max !== undefined && value > measure.max) ||
          (measure.integer && !Number.isInteger(value))
        ) {
          out.add(
            valuesFile,
            lineNumber,
            `${weekCodes[week]}: ${cell} breaks the validation of ${measureCode}`,
          );
        } else if ((cell.split('.')[1]?.length ?? 0) > measure.decimals) {
          out.add(
            valuesFile,
            lineNumber,
            `${weekCodes[week]}: ${cell} has more than ${measure.decimals} decimals`,
          );
        }
      }
    }
  }

  return { ok: out.issues.length === 0, issues: out.issues, truncated: out.truncated, stats };
}
