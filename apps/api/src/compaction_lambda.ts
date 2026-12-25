import type { S3Event } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { ScenarioCubesMachine } from './cube';
import { parseCompactionRequestKey } from './event_log/compaction_requests';
import { compactScenario, type CompactionResult } from './event_log/compaction';
import { DynamoLogStore } from './event_log/dynamo_log_store';
import type { BlobStore, LogStore } from './event_log/log_store';
import { S3BlobStore } from './event_log/s3_blob_store';
import type { StateMachine } from './event_log/scenario_replica';

export interface CompactionDependencies<S> {
  readonly log: LogStore;
  readonly blobs: BlobStore;
  readonly machine: StateMachine<S>;
  readonly logLine?: (line: string) => void;
}

export interface CompactionBatchResult {
  readonly compacted: ReadonlyArray<CompactionResult & { readonly scenarioId: string }>;
  /** Marker keys that did not name a scenario, skipped. */
  readonly ignored: readonly string[];
}

/** S3 URL-encodes object keys in events: spaces become `+`, other bytes `%XX`. */
function decodeKey(raw: string): string {
  return decodeURIComponent(raw.replace(/\+/g, ' '));
}

/**
 * Handles the S3 `ObjectCreated` events on `compaction-requests/` (design §5.4). Markers of one
 * scenario collapse into one compaction. Every scenario is attempted; if any fails the function
 * throws afterwards, so Lambda's asynchronous retry runs the batch again. A repeat is cheap and
 * safe: a scenario that is already compacted at its tail is left alone, and blobs and the base
 * pointer are never overwritten, so concurrent compactions cannot damage one another.
 */
export async function processCompactionRequests<S>(
  event: S3Event,
  deps: CompactionDependencies<S>,
): Promise<CompactionBatchResult> {
  const scenarios = new Set<string>();
  const ignored: string[] = [];
  for (const record of event.Records) {
    const key = decodeKey(record.s3.object.key);
    const scenarioId = parseCompactionRequestKey(key);
    if (scenarioId === undefined) {
      ignored.push(key);
    } else {
      scenarios.add(scenarioId);
    }
  }
  const compacted: Array<CompactionResult & { scenarioId: string }> = [];
  const failures: unknown[] = [];
  for (const scenarioId of scenarios) {
    try {
      const result = await compactScenario(deps.log, deps.blobs, deps.machine, scenarioId);
      compacted.push({ ...result, scenarioId });
      deps.logLine?.(
        JSON.stringify({
          message: 'scenario compacted',
          scenarioId,
          advanced: result.advanced,
          version: result.pointer.version,
        }),
      );
    } catch (error) {
      failures.push(error);
      deps.logLine?.(
        JSON.stringify({ message: 'compaction failed', scenarioId, error: String(error) }),
      );
    }
  }
  for (const key of ignored) {
    deps.logLine?.(JSON.stringify({ message: 'ignored object', key }));
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `${failures.length} compaction(s) failed`);
  }
  return { compacted, ignored };
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`${name} is not set`);
  }
  return value;
}

let shared: CompactionDependencies<unknown> | undefined;

/** Entry point of the `compaction` Lambda, started by S3 events on `compaction-requests/`. */
export async function handler(event: S3Event): Promise<CompactionBatchResult> {
  shared ??= {
    log: new DynamoLogStore({
      client: new DynamoDBClient({}),
      tableName: requireEnv('LOG_TABLE_NAME'),
    }),
    blobs: new S3BlobStore(requireEnv('DATA_BUCKET')),
    machine: new ScenarioCubesMachine() as StateMachine<unknown>,
    logLine: (line) => {
      console.log(line);
    },
  };
  return processCompactionRequests(event, shared);
}
