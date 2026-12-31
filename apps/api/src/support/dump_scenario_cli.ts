import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ScenarioRegistry } from '../cells/scenario_registry';
import { ScenarioCubesMachine } from '../cube';
import { DynamoLogStore } from '../event_log/dynamo_log_store';
import { S3BlobStore } from '../event_log/s3_blob_store';
import { HeadDocuments } from '../model_document/loaded_model';
import { dumpScenario, type LineSink } from './scenario_dump';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set`);
  }
  return value;
}

/** Writes lines to a file, synchronously: the dump runs inside one read of the replica. */
class FileSink implements LineSink {
  private readonly descriptor: number;
  public constructor(path: string) {
    this.descriptor = openSync(path, 'w');
  }
  public write(line: string): void {
    writeSync(this.descriptor, `${line}\n`);
  }
  public close(): void {
    closeSync(this.descriptor);
  }
}

const USAGE =
  'Usage: support:dump --scenario <scenario code> --cube <cube code> --out <directory>\n' +
  'Needs LOG_TABLE_NAME, DATA_BUCKET and AWS credentials for the environment.';

/** Dumps one scenario of one cube as CSV in the import file format (design §19.5). */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      scenario: { type: 'string' },
      cube: { type: 'string' },
      out: { type: 'string' },
    },
  });
  if (values.scenario === undefined || values.cube === undefined || values.out === undefined) {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  const log = new DynamoLogStore({
    client: new DynamoDBClient({}),
    tableName: requireEnv('LOG_TABLE_NAME'),
  });
  const blobs = new S3BlobStore(requireEnv('DATA_BUCKET'));
  // The head in either format (tech spec §4.6): the dump reads the tree and the attribute model.
  const head = await new HeadDocuments(log, blobs).current();
  if (head === undefined) {
    throw new Error('the environment has no model yet');
  }
  const registry = new ScenarioRegistry(log, blobs, new ScenarioCubesMachine(), {
    maxScenarios: 1,
  });
  mkdirSync(values.out, { recursive: true });
  const stem = join(values.out, `${values.scenario}_${values.cube}`);
  const valuesSink = new FileSink(`${stem}_values.csv`);
  const holdsSink = new FileSink(`${stem}_holds.csv`);
  try {
    const result = await dumpScenario(registry, head.document, values.scenario, values.cube, {
      values: valuesSink,
      holds: holdsSink,
    });
    process.stdout.write(
      `${String(result.valueCells)} values in ${String(result.valueRows)} lines -> ${stem}_values.csv\n` +
        `${String(result.heldCells)} held cells in ${String(result.holdRows)} lines -> ${stem}_holds.csv\n`,
    );
  } finally {
    valuesSink.close();
    holdsSink.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
