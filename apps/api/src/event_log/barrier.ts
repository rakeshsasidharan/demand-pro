import { putResolved } from './put_resolved';
import { applyEntry, catchUp, type Replica } from './replica';
import { retryTransient, type LogItem, type ProtocolContext } from './types';

/** The commit id of a scenario's barrier for a model version: the same on every retry. */
export function barrierCommitId(scenarioId: string, modelVersion: number): string {
  return `barrier-${modelVersion}-${scenarioId}`;
}

/**
 * Appends the barrier that installs `target` into the scenario's log, unless the replica's log
 * already has it. Idempotent: the barrier's commit id is fixed, so a retry, a second admin
 * resuming an abandoned change and a committer healing a lagging scenario all converge on one
 * barrier. Entries after a barrier are planned against the new model by construction.
 */
export async function appendBarrier(
  ctx: ProtocolContext,
  replica: Replica,
  target: number,
): Promise<void> {
  for (;;) {
    await catchUp(ctx, replica);
    if (replica.modelVersion >= target) {
      return;
    }
    const item: LogItem = {
      scenarioId: replica.scenarioId,
      version: replica.version + 1,
      commitId: barrierCommitId(replica.scenarioId, target),
      kind: 'barrier',
      modelVersion: target,
      at: ctx.clock.now(),
    };
    if ((await putResolved(ctx, item)) === 'won') {
      await applyEntry(ctx, replica, item);
      return;
    }
  }
}

/**
 * Heals a scenario that missed a published model change, for example one copied while the
 * change ran: appends the barrier for the model the fence says is in force.
 */
export async function ensureModelCurrent(ctx: ProtocolContext, replica: Replica): Promise<void> {
  const fence = await retryTransient(() => ctx.log.getFence());
  if (replica.modelVersion < fence.modelVersion) {
    await appendBarrier(ctx, replica, fence.modelVersion);
  }
}
