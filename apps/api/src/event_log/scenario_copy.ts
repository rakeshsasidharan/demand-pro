import { assertModelOpen } from './commit';
import { baseKeyFor, catchUp, loadReplica } from './replica';
import { serializeBase } from './state';
import { contentHash } from './compaction';
import {
  ConditionFailedError,
  retryTransient,
  type ProtocolContext,
  type ScenarioMeta,
} from './types';

export class ScenarioExistsError extends Error {
  public constructor(scenarioId: string) {
    super(`scenario ${scenarioId} already exists`);
    this.name = 'ScenarioExistsError';
  }
}

/**
 * Copies a scenario. The new scenario's base is the source's state at one exact version, written
 * as an immutable blob, and its own log starts at version 1 above it. Edits to the source after
 * that version do not reach the copy, and a copy never blocks the source.
 *
 * The copy is created by one conditional put of the new `META`; a crash before it leaves an
 * unreferenced blob. Copying while a model change holds the fence is refused: the copy would
 * record a model version that is about to be superseded (a copy that slips through is healed by
 * the next commit, see `ensureModelCurrent`).
 */
export async function copyScenario(
  ctx: ProtocolContext,
  sourceId: string,
  targetId: string,
): Promise<ScenarioMeta> {
  await assertModelOpen(ctx);
  const replica = await loadReplica(ctx, sourceId);
  await catchUp(ctx, replica);
  const text = serializeBase(0, replica.modelVersion, replica.state);
  const key = baseKeyFor(targetId, 0, contentHash(text));
  await retryTransient(() => ctx.blobs.put(key, text));
  const meta: ScenarioMeta = {
    scenarioId: targetId,
    epoch: 0,
    baseVersion: 0,
    baseKey: key,
    baseModelVersion: replica.modelVersion,
  };
  try {
    await retryTransient(() => ctx.log.createMeta(meta));
  } catch (error) {
    if (!(error instanceof ConditionFailedError)) {
      throw error;
    }
    const existing = await retryTransient(() => ctx.log.getMeta(targetId));
    if (existing?.baseKey !== key) {
      throw new ScenarioExistsError(targetId);
    }
  }
  return meta;
}
