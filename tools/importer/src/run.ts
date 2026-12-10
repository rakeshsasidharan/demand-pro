import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  fileSource,
  parseCsvLine,
  type ImportOptions,
  type ImportReport,
  type ImportService,
} from '@demandpro/api/import';

export const USAGE = `Usage:
  importer members --members <members.csv> [--levels <levels.csv>]
  importer intersections --cube <code> <file.csv>
  importer values --cube <code> <file.csv>
  importer fixture <directory>

Options (all commands):
  --user <name>        Recorded on imported values and in the audit trail (default: importer)
  --max-issues <n>     List at most n problems per run (default: 200)

members        Imports dimension levels and members. Members are merged by dimension and code.
intersections  Imports the leaf-member combinations of a cube. Existing ones are left alone.
values         Imports a weekly values matrix. Closed weeks may be written (D13) and are audited.
fixture        Imports a tools/datagen fixture: members, then each cube's intersections and values.
               The dimensions, scenarios, cubes and measures must already exist.

The database is DATABASE_URL (default: the docker-compose database).
Any problem in a file aborts that import and nothing from it is saved. Exit code 1 on problems.`;

export class UsageError extends Error {}

export type Command =
  | { readonly kind: 'members'; readonly members: string; readonly levels?: string }
  | { readonly kind: 'intersections' | 'values'; readonly cube: string; readonly file: string }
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
    case 'intersections':
    case 'values': {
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

async function cubeCodes(directory: string): Promise<string[]> {
  const text = await readFile(join(directory, 'cubes.csv'), 'utf8');
  return text
    .split('\n')
    .slice(1)
    .filter((line) => line.trim() !== '')
    .map((line) => parseCsvLine(line)[0] ?? '');
}

/** Runs a parsed command against an import service. Stops at the first import that fails. */
export async function execute(
  { command, options }: Parsed,
  service: ImportService,
): Promise<RunResult> {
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
        service.importMembers({ members, ...(levels === undefined ? {} : { levels }) }, options),
      );
      return { ok, output };
    }
    case 'intersections':
    case 'values': {
      const source = await fileSource(command.file);
      const ok = await step(`${command.kind} (${command.cube})`, () =>
        command.kind === 'intersections'
          ? service.importIntersections(command.cube, source, options)
          : service.importValues(command.cube, source, options),
      );
      return { ok, output };
    }
    case 'fixture': {
      const dir = command.directory;
      const ok = await step('members', async () =>
        service.importMembers(
          {
            levels: await fileSource(join(dir, 'levels.csv')),
            members: await fileSource(join(dir, 'members.csv')),
          },
          options,
        ),
      );
      if (!ok) {
        return { ok, output };
      }
      for (const cube of await cubeCodes(dir)) {
        const lower = cube.toLowerCase();
        if (
          !(await step(`intersections (${cube})`, async () =>
            service.importIntersections(
              cube,
              await fileSource(join(dir, `intersections_${lower}.csv`)),
              options,
            ),
          ))
        ) {
          return { ok: false, output };
        }
        if (
          !(await step(`values (${cube})`, async () =>
            service.importValues(cube, await fileSource(join(dir, `values_${lower}.csv`)), options),
          ))
        ) {
          return { ok: false, output };
        }
      }
      return { ok: true, output };
    }
  }
}
