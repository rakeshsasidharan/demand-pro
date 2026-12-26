import { randomUUID } from 'node:crypto';
import type { BlobStore } from './log_store';

/**
 * Compaction requests (design §5.4): a marker object whose key names the scenario. An S3 event
 * on the prefix starts the compactor, so the API, the importer and the model change code need no
 * permission to invoke it and no database. Markers of one scenario collapse into one compaction.
 */
export const COMPACTION_REQUEST_PREFIX = 'compaction-requests/';

/** Why a compaction was asked for. Only for the logs. */
export type CompactionReason = 'catch_up' | 'import' | 'model_change';

/** Cells a replica applied past its base before it asks for a fresh one (tech spec §15.2). */
export const COMPACTION_REQUEST_CELLS = 100_000;
/** One marker per scenario per instance per interval, however many requests ask. */
export const COMPACTION_REQUEST_INTERVAL_MS = 60_000;

export function compactionRequestKey(scenarioId: string, requestId: string): string {
  return `${COMPACTION_REQUEST_PREFIX}${scenarioId}/${requestId}`;
}

/** The scenario a marker key names, or undefined for a key that is not a request marker. */
export function parseCompactionRequestKey(key: string): string | undefined {
  const match = /^compaction-requests\/([1-9][0-9]{0,17})\/[A-Za-z0-9._-]+$/.exec(key);
  return match?.[1];
}

export interface CompactionRequesterOptions {
  readonly intervalMs?: number;
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly log?: (event: string, fields: Record<string, unknown>) => void;
}

/**
 * Drops request markers, at most one per scenario per interval. Asking never fails the caller:
 * a request that cannot be written is only logged, because the next trigger asks again and
 * nothing depends on a compaction happening at once.
 */
export class CompactionRequester {
  private readonly last = new Map<string, number>();

  public constructor(
    private readonly markers: BlobStore,
    private readonly options: CompactionRequesterOptions = {},
  ) {}

  /** Whether a marker was written (false when one was written within the interval). */
  public async request(scenarioId: string, reason: CompactionReason): Promise<boolean> {
    const now = (this.options.now ?? Date.now)();
    const previous = this.last.get(scenarioId);
    if (
      previous !== undefined &&
      now - previous < (this.options.intervalMs ?? COMPACTION_REQUEST_INTERVAL_MS)
    ) {
      return false;
    }
    this.last.set(scenarioId, now);
    try {
      await this.markers.putIfAbsent(
        compactionRequestKey(scenarioId, (this.options.newId ?? randomUUID)()),
        new Uint8Array(0),
      );
      this.options.log?.('compaction.requested', { scenarioId, reason });
      return true;
    } catch (error) {
      this.last.delete(scenarioId);
      this.options.log?.('compaction.request_failed', {
        scenarioId,
        reason,
        error: String(error),
      });
      return false;
    }
  }

  public requestAll(scenarioIds: readonly string[], reason: CompactionReason): Promise<void> {
    return Promise.all(scenarioIds.map((id) => this.request(id, reason))).then(() => undefined);
  }
}
