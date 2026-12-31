import { auditChangesKey, INLINE_SUMMARY_BYTES } from '../attribute_history/change_summary';
import { decodeDelta, type DeltaAuditRow } from '../cube/cell_delta';
import { ENTRY_FORMAT_POLICY, openBody, type FormatPolicy } from './stored_format';
import type { BlobStore } from './log_store';
import type { LogEntry, ModelChangeRecord } from './log_types';

/**
 * The projections of design §5.6 and §12: audit rows of each delta, as `AUDIT#<scenario>#<measure>`
 * items, and one `MODELLOG` row per model change. They are derived from the log by a stream
 * consumer, which is the only writer, so the API can neither forge nor erase them. Writes are
 * idempotent: every row has a key made from the version and the row's index, so a replayed or
 * out-of-order batch writes the same items again, never new ones.
 */

/** One edit or hold of one measure, as the history endpoint reads it. */
export interface AuditItem {
  readonly pk: string;
  readonly sk: string;
  readonly scenarioId: string;
  readonly measureId: string;
  readonly version: number;
  /** Position of the row inside its delta. */
  readonly index: number;
  /** Epoch milliseconds of the commit. */
  readonly at: number;
  readonly user: string | null;
  readonly row: DeltaAuditRow;
  /**
   * The row's change summary (`attribute_history/change_summary`), when it fits inline. At most
   * one of `changes` and `changesKey` is set; a row with neither predates summaries (D30) and
   * the history resolves it through the legacy scopes.
   */
  readonly changes?: Uint8Array;
  /** Blob key of a summary larger than `INLINE_SUMMARY_BYTES`, under `audit-changes/`. */
  readonly changesKey?: string;
}

/** One model change, as `model_change` rows were. */
export interface ModelLogItem {
  readonly pk: 'MODELLOG';
  readonly sk: string;
  readonly version: number;
  /** Epoch milliseconds the stream recorded the change at. */
  readonly at: number;
  readonly change: ModelChangeRecord;
}

export function auditPartition(scenarioId: string, measureId: string): string {
  return `AUDIT#${scenarioId}#${measureId}`;
}

function padded(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/** Sorts by time, then version, then position: newest first when read backwards. */
export function auditSortKey(at: number, version: number, index: number): string {
  return `${padded(at, 13)}#${padded(version, 12)}#${padded(index, 5)}`;
}

export function modelLogSortKey(version: number): string {
  return padded(version, 12);
}

export interface AuditQuery {
  readonly limit: number;
  /** The `sk` of the last item of the previous page (`ExclusiveStartKey`). */
  readonly startAfter?: string;
}

export interface AuditPage {
  readonly items: readonly AuditItem[];
  /** Pass as `startAfter` for the next page; absent on the last page. */
  readonly next?: string;
}

/** The audit side of the table, with DynamoDB semantics. */
export interface AuditStore {
  /** Writes the items; an item that exists is overwritten with the same content. */
  putAudit(items: readonly AuditItem[]): Promise<void>;
  putModelLog(items: readonly ModelLogItem[]): Promise<void>;
  /** Items of one measure of one scenario, newest first. */
  queryAudit(scenarioId: string, measureId: string, query: AuditQuery): Promise<AuditPage>;
  /** Model changes, newest first. */
  queryModelLog(query: AuditQuery): Promise<{ items: readonly ModelLogItem[]; next?: string }>;
}

/**
 * The audit items of one delta entry. Other kinds of entry carry none. A change summary larger
 * than `INLINE_SUMMARY_BYTES` is written to its blob first; the key is fixed per row, so a
 * replay finds it there and writes nothing new.
 */
export async function auditItemsOf(
  entry: LogEntry,
  blobs: BlobStore,
  policy: FormatPolicy = ENTRY_FORMAT_POLICY,
): Promise<AuditItem[]> {
  if (entry.kind !== 'delta') {
    return [];
  }
  let stored = entry.payload;
  if (stored === undefined && entry.blobKey !== undefined) {
    stored = await blobs.get(entry.blobKey);
    if (stored === undefined) {
      throw new Error(`delta blob ${entry.blobKey} of version ${entry.version} is missing`);
    }
  }
  if (stored === undefined) {
    return [];
  }
  const what = `delta of scenario ${entry.scenarioId} version ${String(entry.version)}`;
  const delta = decodeDelta(openBody(what, stored, policy).body);
  return Promise.all(
    delta.audit.map(async (row, index): Promise<AuditItem> => {
      const item: AuditItem = {
        pk: auditPartition(entry.scenarioId, row.measureId),
        sk: auditSortKey(entry.at, entry.version, index),
        scenarioId: entry.scenarioId,
        measureId: row.measureId,
        version: entry.version,
        index,
        at: entry.at,
        user: entry.user ?? null,
        row,
      };
      const summary = delta.summaries?.[index] ?? null;
      if (summary === null) {
        return item;
      }
      if (summary.byteLength <= INLINE_SUMMARY_BYTES) {
        return { ...item, changes: summary };
      }
      const changesKey = auditChangesKey(entry.scenarioId, entry.version, index);
      await blobs.putIfAbsent(changesKey, summary);
      return { ...item, changesKey };
    }),
  );
}

/** Records of a DynamoDB stream, reduced to what the projection reads. */
export interface ProjectionRecord {
  readonly sequenceNumber: string;
  /** The new image of an inserted or modified item, binary attributes as bytes. */
  readonly entry?: LogEntry;
  /** `MODEL/HEAD` after a change. */
  readonly head?: {
    readonly version: number;
    readonly change: ModelChangeRecord;
    readonly at: number;
  };
}

export interface ProjectionResult {
  /** Sequence numbers of the records that failed; Lambda retries from the first of them. */
  readonly failed: readonly string[];
  readonly auditWritten: number;
  readonly modelLogWritten: number;
}

/**
 * Projects a batch. Every record is attempted independently, so one bad delta does not hold the
 * others back, and the failures are reported for a partial-batch retry. The same batch twice,
 * or in any order, leaves the same items.
 */
export async function projectBatch(
  records: readonly ProjectionRecord[],
  store: AuditStore,
  blobs: BlobStore,
  policy: FormatPolicy = ENTRY_FORMAT_POLICY,
): Promise<ProjectionResult> {
  const failed: string[] = [];
  let auditWritten = 0;
  let modelLogWritten = 0;
  for (const record of records) {
    try {
      if (record.entry !== undefined) {
        const items = await auditItemsOf(record.entry, blobs, policy);
        if (items.length > 0) {
          await store.putAudit(items);
          auditWritten += items.length;
        }
      }
      if (record.head !== undefined) {
        await store.putModelLog([
          {
            pk: 'MODELLOG',
            sk: modelLogSortKey(record.head.version),
            version: record.head.version,
            at: record.head.at,
            change: record.head.change,
          },
        ]);
        modelLogWritten += 1;
      }
    } catch {
      failed.push(record.sequenceNumber);
    }
  }
  return { failed, auditWritten, modelLogWritten };
}
