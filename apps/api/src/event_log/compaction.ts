import { baseKeyFor, catchUp, loadReplica } from './replica';
import { serializeBase, stateDigest } from './state';
import { ConditionFailedError, retryTransient, type ProtocolContext } from './types';

export interface CompactionResult {
  readonly compacted: boolean;
  readonly baseVersion: number;
}

/** A short stable hash of text (FNV-1a, 32 bit): enough to name a blob by its content. */
export function contentHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Writes a new base blob at the current head and moves the base pointer to it, when the log has
 * grown by `minEntries` past the current base.
 *
 * The blob is named by version and content, so a repeat writes the same bytes. The pointer moves
 * with a compare-and-set on the old base version: two compactors cannot both move it. A crash
 * between the blob write and the pointer update leaves an unreferenced blob and an intact log.
 * Log entries are never touched here; {@link truncateLog} removes old ones later.
 */
export async function compact(
  ctx: ProtocolContext,
  scenarioId: string,
  minEntries: number,
): Promise<CompactionResult> {
  const meta = await retryTransient(() => ctx.log.getMeta(scenarioId));
  if (meta === undefined) {
    throw new Error(`scenario ${scenarioId} has no META item`);
  }
  const replica = await loadReplica(ctx, scenarioId);
  await catchUp(ctx, replica);
  if (replica.version - meta.baseVersion < minEntries) {
    return { compacted: false, baseVersion: meta.baseVersion };
  }
  const text = serializeBase(replica.version, replica.modelVersion, replica.state);
  const key = baseKeyFor(
    scenarioId,
    replica.version,
    contentHash(text + stateDigest(replica.state)),
  );
  await retryTransient(() => ctx.blobs.put(key, text));
  try {
    await retryTransient(() =>
      ctx.log.advanceBase(scenarioId, meta.baseVersion, {
        baseVersion: replica.version,
        baseKey: key,
        baseModelVersion: replica.modelVersion,
      }),
    );
  } catch (error) {
    if (!(error instanceof ConditionFailedError)) {
      throw error;
    }
    // Another compactor moved it, or our own retry already did: either way the pointer is ahead.
    const now = await retryTransient(() => ctx.log.getMeta(scenarioId));
    return { compacted: now?.baseKey === key, baseVersion: now?.baseVersion ?? meta.baseVersion };
  }
  return { compacted: true, baseVersion: replica.version };
}

/**
 * Deletes log entries at or below `base - keep`. The store refuses anything above the base
 * version, so a replica can always start from the base and read the tail that remains.
 */
export async function truncateLog(
  ctx: ProtocolContext,
  scenarioId: string,
  keep: number,
): Promise<number> {
  const meta = await retryTransient(() => ctx.log.getMeta(scenarioId));
  if (meta === undefined || meta.baseVersion - keep <= 0) {
    return 0;
  }
  return retryTransient(() => ctx.log.deleteLogItems(scenarioId, meta.baseVersion - keep));
}
