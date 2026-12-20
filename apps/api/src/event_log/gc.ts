import { loadDelta } from './replica';
import { retryTransient, type ProtocolContext } from './types';

/** Prefixes the collector manages. Model blobs are small and kept by their own retention. */
export const COLLECTED_PREFIXES = ['deltas/', 'bases/', 'imports/'] as const;

export interface GcOptions {
  /**
   * A blob is never deleted before it is this old. It must exceed the longest time between
   * uploading a blob and putting the log entry that references it (the Lambda timeout), plus
   * clock skew, and the time a replica needs to load a base it read the pointer of.
   */
  readonly graceMs: number;
}

export interface GcResult {
  readonly scanned: number;
  readonly deleted: string[];
}

/**
 * Mark and sweep. Roots are every scenario's base pointer and every blob a surviving log entry
 * names, including the parts of an import. The sweep deletes unreferenced blobs older than the
 * grace period: orphans from crashed commits, replaced bases and truncated entries.
 */
export async function collectGarbage(ctx: ProtocolContext, options: GcOptions): Promise<GcResult> {
  const marked = new Set<string>();
  for (const scenarioId of await retryTransient(() => ctx.log.listScenarioIds())) {
    const meta = await retryTransient(() => ctx.log.getMeta(scenarioId));
    if (meta !== undefined) {
      marked.add(meta.baseKey);
    }
    let after = 0;
    for (;;) {
      const page = await retryTransient(() => ctx.log.listLogItems(scenarioId, after, 500));
      if (page.length === 0) {
        break;
      }
      for (const item of page) {
        if (item.deltaKey !== undefined) {
          marked.add(item.deltaKey);
          for (const delta of await loadDelta(ctx, item.deltaKey).catch(() => [])) {
            for (const part of delta.parts ?? []) {
              marked.add(part);
            }
          }
        }
      }
      after = page[page.length - 1]?.version ?? after;
    }
  }
  const now = ctx.clock.now();
  const deleted: string[] = [];
  let scanned = 0;
  for (const prefix of COLLECTED_PREFIXES) {
    for (const blob of await retryTransient(() => ctx.blobs.list(prefix))) {
      scanned += 1;
      if (!marked.has(blob.key) && now - blob.lastModified > options.graceMs) {
        await retryTransient(() => ctx.blobs.delete(blob.key));
        deleted.push(blob.key);
      }
    }
  }
  return { scanned, deleted };
}
