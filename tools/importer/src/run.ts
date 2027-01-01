import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  csvRow,
  fileSource,
  parseCsvLine,
  textSource,
  type CsvSource,
  type ImportReport,
} from '@demandpro/api/import';
import {
  diskValuesSource,
  type ImportRequest,
  type ValuesFileSource,
} from '@demandpro/api/import_pipeline';

/** What every import of the command takes besides its files (the job id is made per import). */
export type ImportOptions = Omit<ImportRequest, 'jobId'>;

/** The imports the command line runs: the import pipeline over the model document and the logs. */
export interface Importer {
  importMembers(
    files: { readonly levels?: CsvSource; readonly members: CsvSource },
    request: ImportRequest,
  ): Promise<ImportReport>;
  /** A main items file (tech spec §5) into the dimension with this code. */
  importItems(
    dimensionCode: string,
    source: CsvSource,
    request: ImportRequest,
  ): Promise<ImportReport>;
  /** An attribute value file (`code,description`, tech spec §5) into one attribute's list. */
  importAttributeValues(
    dimensionCode: string,
    attributeCode: string,
    source: CsvSource,
    request: ImportRequest,
  ): Promise<ImportReport>;
  importIntersections(
    cubeCode: string,
    source: CsvSource,
    request: ImportRequest,
  ): Promise<ImportReport>;
  importValues(
    cubeCode: string,
    source: ValuesFileSource,
    request: ImportRequest,
  ): Promise<ImportReport>;
  importHolds(
    cubeCode: string,
    source: ValuesFileSource,
    request: ImportRequest,
  ): Promise<ImportReport>;
}

/** A job id for one import of the command line. */
function request(options: ImportOptions): ImportRequest {
  return { ...options, jobId: `cli-${randomUUID()}` };
}

async function valuesSource(path: string): Promise<ValuesFileSource> {
  return diskValuesSource(basename(path), path, (await stat(path)).size);
}

export const USAGE = `Usage:
  importer members --members <members.csv> [--levels <levels.csv>]
  importer attribute-values --dimension <code> --attribute <code> <values.csv>
  importer items --dimension <code> <items.csv>
  importer intersections --cube <code> <file.csv>
  importer values --cube <code> <file.csv>
  importer holds --cube <code> <file.csv>
  importer fixture <directory>

Options (all commands):
  --user <name>        Recorded on imported values and in the audit trail (default: importer)
  --max-issues <n>     List at most n problems per run (default: 200)

members        Imports dimension levels and members. Members are merged by dimension and code.
attribute-values  Imports an attribute's value file: code, description. New values are added, known ones
               get the description. Import the lists before the main items files.
items          Imports a dimension's main items file: code, name, then one column per attribute code
               with value codes. A value code must be in the attribute's list (a problem is reported
               per row and nothing is imported), new attributes are added, existing main items are
               updated, nothing is deleted. Needs a model in the attribute format
               (pnpm convert:attributes).
intersections  Imports the leaf-member combinations of a cube. Existing ones are left alone.
values         Imports a weekly values matrix. Closed weeks may be written (D13) and are audited.
holds          Imports held cells from a support dump holds file: 1 marks a held cell, empty leaves it as is.
fixture        Imports a tools/datagen fixture: the value lists (attribute_values.csv), the main items
               file of each dimension, then each cube's
               intersections and values. The model (dimensions, attributes, scenarios, cubes,
               measures) must already exist in the attribute format: pnpm db:seed creates it from
               a fixture.

The environment is the one LOG_TABLE_NAME, DATA_BUCKET and your AWS credentials name.
Any problem in a file aborts that import and nothing from it is saved. Exit code 1 on problems.`;

export class UsageError extends Error {}

export type Command =
  | { readonly kind: 'members'; readonly members: string; readonly levels?: string }
  | { readonly kind: 'items'; readonly dimension: string; readonly file: string }
  | {
      readonly kind: 'attribute-values';
      readonly dimension: string;
      readonly attribute: string;
      readonly file: string;
    }
  | {
      readonly kind: 'intersections' | 'values' | 'holds';
      readonly cube: string;
      readonly file: string;
    }
  | { readonly kind: 'fixture'; readonly directory: string };

export interface Parsed {
  readonly command: Command;
  readonly options: ImportOptions;
}

export function parseCommand(argv: readonly string[]): Parsed {
  const [name, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    strict: true,
    options: {
      members: { type: 'string' },
      levels: { type: 'string' },
      cube: { type: 'string' },
      dimension: { type: 'string' },
      attribute: { type: 'string' },
      user: { type: 'string', default: 'importer' },
      'max-issues': { type: 'string' },
    },
  });
  let maxIssues: number | undefined;
  if (values['max-issues'] !== undefined) {
    maxIssues = Number(values['max-issues']);
    if (!Number.isInteger(maxIssues) || maxIssues < 1) {
      throw new UsageError('--max-issues must be a positive whole number');
    }
  }
  const options: ImportOptions = {
    user: values.user,
    limit: 'none',
    ...(maxIssues === undefined ? {} : { maxIssues }),
  };
  switch (name) {
    case 'members': {
      if (values.members === undefined) {
        throw new UsageError('members needs --members <members.csv>');
      }
      return {
        command: {
          kind: 'members',
          members: values.members,
          ...(values.levels === undefined ? {} : { levels: values.levels }),
        },
        options,
      };
    }
    case 'items': {
      const [file] = positionals;
      if (values.dimension === undefined || file === undefined) {
        throw new UsageError('items needs --dimension <code> and a CSV file');
      }
      return { command: { kind: 'items', dimension: values.dimension, file }, options };
    }
    case 'attribute-values': {
      const [file] = positionals;
      if (values.dimension === undefined || values.attribute === undefined || file === undefined) {
        throw new UsageError(
          'attribute-values needs --dimension <code>, --attribute <code> and a CSV file',
        );
      }
      return {
        command: {
          kind: 'attribute-values',
          dimension: values.dimension,
          attribute: values.attribute,
          file,
        },
        options,
      };
    }
    case 'intersections':
    case 'values':
    case 'holds': {
      const [file] = positionals;
      if (values.cube === undefined || file === undefined) {
        throw new UsageError(`${name} needs --cube <code> and a CSV file`);
      }
      return { command: { kind: name, cube: values.cube, file }, options };
    }
    case 'fixture': {
      const [directory] = positionals;
      if (directory === undefined) {
        throw new UsageError('fixture needs a directory');
      }
      return { command: { kind: 'fixture', directory }, options };
    }
    default:
      throw new UsageError(
        name === undefined ? 'a command is required' : `unknown command "${name}"`,
      );
  }
}

export function formatReport(label: string, report: ImportReport): string {
  const lines: string[] = [];
  const stats = Object.entries(report.stats)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  lines.push(
    report.ok
      ? `${label}: imported (${stats}) in ${report.durationMs} ms`
      : `${label}: FAILED, nothing was saved (${report.totalIssues} problem${report.totalIssues === 1 ? '' : 's'})`,
  );
  for (const issue of report.issues) {
    const where = issue.row === 0 ? issue.file : `${issue.file} row ${issue.row}`;
    lines.push(
      `  ${where}${issue.column === undefined ? '' : ` [${issue.column}]`}: ${issue.reason}`,
    );
  }
  if (report.truncated) {
    lines.push(
      `  ... and ${report.totalIssues - report.issues.length} more (raise --max-issues to list them)`,
    );
  }
  return lines.join('\n');
}

export interface RunResult {
  /** True when every import in the command was committed. */
  readonly ok: boolean;
  readonly output: string[];
}

/** The codes in the first column of a fixture file, for example `dimensions.csv`. */
async function firstColumn(directory: string, file: string): Promise<string[]> {
  const text = await readFile(join(directory, file), 'utf8');
  return text
    .split('\n')
    .slice(1)
    .filter((line) => line.trim() !== '')
    .map((line) => parseCsvLine(line)[0] ?? '');
}

/**
 * The value lists of a fixture's `attribute_values.csv` (`dimension_code`, `attribute_code`,
 * `code`, `description`), each as an attribute value file. A fixture without the file has none.
 */
async function valueLists(
  directory: string,
): Promise<{ dimension: string; attribute: string; text: string }[]> {
  let text: string;
  try {
    text = await readFile(join(directory, 'attribute_values.csv'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  const lists = new Map<string, { dimension: string; attribute: string; lines: string[] }>();
  for (const line of text.split('\n').slice(1)) {
    if (line.trim() === '') {
      continue;
    }
    const [dimension = '', attribute = '', code = '', description = ''] = parseCsvLine(line);
    const key = `${dimension}|${attribute}`;
    const list = lists.get(key) ?? { dimension, attribute, lines: [] };
    list.lines.push(csvRow([code, description]));
    lists.set(key, list);
  }
  return [...lists.values()].map(({ dimension, attribute, lines }) => ({
    dimension,
    attribute,
    text: `code,description\n${lines.join('\n')}\n`,
  }));
}

/** Runs a parsed command against the importer. Stops at the first import that fails. */
export async function execute({ command, options }: Parsed, service: Importer): Promise<RunResult> {
  const output: string[] = [];
  const step = async (label: string, run: () => Promise<ImportReport>): Promise<boolean> => {
    const report = await run();
    output.push(formatReport(label, report));
    return report.ok;
  };
  switch (command.kind) {
    case 'members': {
      const members = await fileSource(command.members);
      const levels = command.levels === undefined ? undefined : await fileSource(command.levels);
      const ok = await step('members', () =>
        service.importMembers(
          { members, ...(levels === undefined ? {} : { levels }) },
          request(options),
        ),
      );
      return { ok, output };
    }
    case 'items': {
      const ok = await step(`items (${command.dimension})`, async () =>
        service.importItems(command.dimension, await fileSource(command.file), request(options)),
      );
      return { ok, output };
    }
    case 'attribute-values': {
      const ok = await step(
        `attribute values (${command.dimension} ${command.attribute})`,
        async () =>
          service.importAttributeValues(
            command.dimension,
            command.attribute,
            await fileSource(command.file),
            request(options),
          ),
      );
      return { ok, output };
    }
    case 'intersections':
    case 'values':
    case 'holds': {
      const ok = await step(`${command.kind} (${command.cube})`, async () => {
        if (command.kind === 'intersections') {
          return service.importIntersections(
            command.cube,
            await fileSource(command.file),
            request(options),
          );
        }
        const source = await valuesSource(command.file);
        return command.kind === 'holds'
          ? service.importHolds(command.cube, source, request(options))
          : service.importValues(command.cube, source, request(options));
      });
      return { ok, output };
    }
    case 'fixture': {
      const dir = command.directory;
      // The main items files name only values the lists have (#264), so the lists go in first.
      for (const list of await valueLists(dir)) {
        if (
          !(await step(`attribute values (${list.dimension} ${list.attribute})`, () =>
            service.importAttributeValues(
              list.dimension,
              list.attribute,
              textSource('attribute_values.csv', list.text),
              request(options),
            ),
          ))
        ) {
          return { ok: false, output };
        }
      }
      for (const dimension of await firstColumn(dir, 'dimensions.csv')) {
        const file = `items_${dimension.toLowerCase()}.csv`;
        if (
          !(await step(`items (${dimension})`, async () =>
            service.importItems(dimension, await fileSource(join(dir, file)), request(options)),
          ))
        ) {
          return { ok: false, output };
        }
      }
      for (const cube of await firstColumn(dir, 'cubes.csv')) {
        const lower = cube.toLowerCase();
        if (
          !(await step(`intersections (${cube})`, async () =>
            service.importIntersections(
              cube,
              await fileSource(join(dir, `intersections_${lower}.csv`)),
              request(options),
            ),
          ))
        ) {
          return { ok: false, output };
        }
        if (
          !(await step(`values (${cube})`, async () =>
            service.importValues(
              cube,
              await valuesSource(join(dir, `values_${lower}.csv`)),
              request(options),
            ),
          ))
        ) {
          return { ok: false, output };
        }
      }
      return { ok: true, output };
    }
  }
}
