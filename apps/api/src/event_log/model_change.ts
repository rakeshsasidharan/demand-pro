import { appendBarrier } from './barrier';
import { loadReplica } from './replica';
import {
  ConditionFailedError,
  ProtocolViolationError,
  retryTransient,
  type Fence,
  type ProtocolContext,
} from './types';

/** Another model change holds a live freeze. */
export class FenceHeldError extends Error {
  public constructor(public readonly expiresAt: number) {
    super('another model change is in progress');
    this.name = 'FenceHeldError';
  }
}

/** The freeze expired and another admin took it over. The new owner finishes the change. */
export class FenceLostError extends Error {
  public constructor() {
    super('the model-change freeze was taken over after it expired');
    this.name = 'FenceLostError';
  }
}

export interface ModelChangeOptions {
  /** How long a freeze lives without being finished. */
  readonly ttlMs: number;
  /**
   * Writes the new model's blobs under a key that includes `target`. It must be idempotent and
   * must finish before any barrier is appended, so every barrier points at existing blobs.
   */
  readonly publishModel: (target: number) => Promise<void>;
}

async function casFence(
  ctx: ProtocolContext,
  next: Fence,
  expectedRevision: number,
): Promise<boolean> {
  try {
    await retryTransient(() => ctx.log.putFence(next, expectedRevision));
    return true;
  } catch (error) {
    if (error instanceof ConditionFailedError) {
      return false;
    }
    throw error;
  }
}

/**
 * Installs the next model version in every scenario (tech design 4.6).
 *
 * 1. Freeze the fence (compare-and-set on its revision). A live freeze held by someone else is
 *    refused; an expired one is taken over and rolled forward to the same target.
 * 2. Publish the new model's blobs.
 * 3. Append a barrier to every scenario's log, repeating the scenario listing until a pass finds
 *    nothing left, so a scenario created meanwhile is covered.
 * 4. Open the fence at the new model version, if this freeze still owns it.
 *
 * Safety comes from the log order, not from the fence: an entry is only appended after the
 * state it was planned against, and a barrier is part of that state, so nothing planned against
 * the old model can follow a barrier. The fence stops edits from being planned and discarded
 * while the change runs, keeps two changes from interleaving, and expires so a crashed admin
 * cannot block edits forever.
 */
export async function changeModel(
  ctx: ProtocolContext,
  options: ModelChangeOptions,
): Promise<number> {
  const before = await retryTransient(() => ctx.log.getFence());
  const now = ctx.clock.now();
  if (before.state === 'frozen' && (before.expiresAt ?? 0) > now) {
    throw new FenceHeldError(before.expiresAt ?? now);
  }
  const target =
    before.state === 'frozen'
      ? (before.target ?? before.modelVersion + 1)
      : before.modelVersion + 1;
  const freezeId = ctx.newId();
  const frozen: Fence = {
    state: 'frozen',
    revision: before.revision + 1,
    modelVersion: before.modelVersion,
    freezeId,
    target,
    expiresAt: now + options.ttlMs,
  };
  if (!(await casFence(ctx, frozen, before.revision))) {
    throw new FenceHeldError(now);
  }

  await options.publishModel(target);

  const done = new Set<string>();
  for (;;) {
    const scenarioIds = (await retryTransient(() => ctx.log.listScenarioIds())).filter(
      (id) => !done.has(id),
    );
    if (scenarioIds.length === 0) {
      break;
    }
    for (const scenarioId of scenarioIds) {
      await appendBarrier(ctx, await loadReplica(ctx, scenarioId), target);
      done.add(scenarioId);
    }
  }

  const current = await retryTransient(() => ctx.log.getFence());
  if (current.freezeId !== freezeId) {
    throw new FenceLostError();
  }
  const opened: Fence = { state: 'open', revision: current.revision + 1, modelVersion: target };
  if (!(await casFence(ctx, opened, current.revision))) {
    throw new FenceLostError();
  }
  return target;
}

/** The initial fence of a fresh store. */
export function initialFence(modelVersion: number): Fence {
  if (!Number.isInteger(modelVersion) || modelVersion < 0) {
    throw new ProtocolViolationError('the model version must be a non-negative integer');
  }
  return { state: 'open', revision: 0, modelVersion };
}
