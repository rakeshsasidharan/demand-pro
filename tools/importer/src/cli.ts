#!/usr/bin/env -S node --import tsx
import { createLocalPool } from '@demandpro/api/db';
import { ImportService } from '@demandpro/api/import';
import { execute, parseCommand, UsageError, USAGE } from './run';

/** `pnpm --filter @demandpro/importer import <command> ...`: see USAGE for the commands. */
const argv = process.argv.slice(2);
if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(argv.length === 0 ? 1 : 0);
}

let parsed;
try {
  parsed = parseCommand(argv);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}\n`);
  process.exit(error instanceof UsageError || error instanceof TypeError ? 2 : 1);
}

const pool = createLocalPool();
try {
  const result = await execute(parsed, new ImportService(pool));
  process.stdout.write(`${result.output.join('\n')}\n`);
  process.exitCode = result.ok ? 0 : 1;
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
