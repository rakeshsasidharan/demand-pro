import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  auditPartition,
  auditSortKey,
  modelLogSortKey,
  type AuditItem,
  type ModelLogItem,
} from '../event_log/audit_projection';
import { auditAttributes, modelLogAttributes } from '../event_log/dynamo_audit_store';
import { entryItem } from '../event_log/dynamo_log_store';
import type { LogEntry } from '../event_log/log_types';

type Item = Record<string, AttributeValue>;

/** 2026-12-10 12:00 UTC: inside the month the guide's example queries look at. */
export const SAMPLE_AT = Date.UTC(2026, 11, 10, 12, 0, 0);

function audit(
  scenarioId: string,
  measureId: string,
  version: number,
  index: number,
  user: string | null,
  row: Partial<AuditItem['row']>,
  at = SAMPLE_AT,
): Item {
  return auditAttributes({
    pk: auditPartition(scenarioId, measureId),
    sk: auditSortKey(at, version, index),
    scenarioId,
    measureId,
    version,
    index,
    at,
    user,
    row: {
      measureId,
      scope: { product: 'p1', period: 'w1' },
      oldAggregate: 100,
      newAggregate: 120,
      method: 'proportional',
      factor: 1.2,
      leafCount: 4,
      heldCount: 0,
      reasonCode: null,
      note: null,
      ...row,
    },
  });
}

function entry(scenarioId: string, version: number, kind: LogEntry['kind']): Item {
  return entryItem({
    scenarioId,
    version,
    commitId: `commit-${scenarioId}-${String(version)}`,
    attempt: 1,
    epoch: 3,
    kind,
    at: SAMPLE_AT + version,
    ...(kind === 'delta' ? { payload: new Uint8Array([1, 2, 3]) } : {}),
    user: 'ada@example.test',
  });
}

function job(id: string, status: 'succeeded' | 'failed', reason?: string): Item {
  return {
    pk: { S: `JOB#${id}` },
    sk: { S: 'JOB' },
    id: { S: id },
    type: { S: 'values' },
    s3Key: { S: `imports/${id}/values.csv` },
    params: { S: JSON.stringify({ cubeCode: 'DEMAND' }) },
    status: { S: status },
    createdAt: { N: String(SAMPLE_AT) },
    attempts: { N: '1' },
    progress: { M: {} },
    createdBy: { S: 'grace@example.test' },
    report: {
      S: JSON.stringify({
        ok: status === 'succeeded',
        issues: reason === undefined ? [] : [{ file: 'values.csv', row: 7, reason }],
      }),
    },
  };
}

/**
 * Items of every kind the table holds, as the guide's example queries meet them: audit rows of
 * two users and methods, model changes, log entries (with a binary payload), the model head and
 * import jobs. Each kind has its own attributes, as in the real table.
 */
export function sampleItems(): Item[] {
  const modelLog = (version: number, user: string, entity: string): Item => {
    const item: ModelLogItem = {
      pk: 'MODELLOG',
      sk: modelLogSortKey(version),
      version,
      at: SAMPLE_AT,
      change: { user, entity, entityId: `${entity}-1`, action: 'create', summary: {} },
    };
    return modelLogAttributes(item);
  };
  return [
    audit('1', 'm-forecast', 4, 0, 'ada@example.test', {}),
    audit('1', 'm-forecast', 5, 0, 'ada@example.test', { method: 'set', reasonCode: 'PROMO' }),
    audit('1', 'm-forecast', 6, 0, 'grace@example.test', { method: 'hold', leafCount: 2 }),
    audit('2', 'm-price', 2, 0, 'grace@example.test', { method: 'set', reasonCode: 'PROMO' }),
    // Before the month the guide looks at.
    audit('1', 'm-forecast', 1, 0, 'ada@example.test', {}, Date.UTC(2026, 10, 2)),
    modelLog(2, 'ada@example.test', 'dimension'),
    modelLog(3, 'grace@example.test', 'measure'),
    entry('1', 1, 'genesis'),
    entry('1', 2, 'delta'),
    entry('1', 3, 'delta'),
    entry('2', 1, 'genesis'),
    {
      pk: { S: 'MODEL' },
      sk: { S: 'HEAD' },
      version: { N: '3' },
      changeUser: { S: 'grace@example.test' },
    },
    job('job-ok', 'succeeded'),
    job('job-bad', 'failed', 'unknown member "XYZ"'),
  ];
}

/**
 * Writes items in the layout of a DynamoDB `ExportTableToPointInTime` export in DYNAMODB_JSON
 * format: `<root>/AWSDynamoDB/<export id>/data/<file>.json.gz`, one `{"Item": …}` per line,
 * split over several files. Returns the glob DuckDB reads.
 */
export function writeSampleExport(root: string, items: readonly Item[] = sampleItems()): string {
  const data = join(root, 'AWSDynamoDB', '01234567890123-abcdef01', 'data');
  mkdirSync(data, { recursive: true });
  const half = Math.ceil(items.length / 2);
  [items.slice(0, half), items.slice(half)].forEach((part, index) => {
    const text = part.map((item) => JSON.stringify({ Item: toExportJson(item) })).join('\n');
    writeFileSync(join(data, `file${String(index)}.json.gz`), gzipSync(`${text}\n`));
  });
  return join(root, 'AWSDynamoDB', '*', 'data', '*.json.gz');
}

/** Binary attributes are base64 text in an export. */
function toExportJson(item: Item): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(item).map(([name, value]) => [
      name,
      value.B === undefined ? value : { B: Buffer.from(value.B).toString('base64') },
    ]),
  );
}
