import { applyEntry, catchUp, deltaKeyFor, type Replica } from './replica';
import { ensureModelCurrent } from './barrier';
import { putResolved } from './put_resolved';
import {
  CommitGaveUpError,
  ModelFrozenError,
  retryTransient,
  type Delta,
  type EntryKind,
  type LogItem,
  type ProtocolContext,
} from './types';

/** What a plan decides after looking at the replica at version `n`. */
export type Plan =
  | { readonly kind: Exclude<EntryKind, 'barrier'>; readonly delta: Delta }
  | { readonly reject: string };

export type CommitResult =
  | { readonly status: 'committed'; readonly version: number; readonly commitId: string }
  | { readonly status: 'rejected'; readonly reason: string; readonly version: number };

export interface CommitOptions {
  /** Attempts before giving up. Each lost race or ambiguous answer counts one. Default 100. */
  readonly maxAttempts?: number;
}

const DEFAULT_ATTEMPTS = 100;

/** Waits out a model change: refuses to start an edit while a live freeze holds the fence. */
export async function assertModelOpen(ctx: ProtocolContext): Promise<void> {
  const fence = await retryTransient(() => ctx.log.getFence());
  if (
    fence.state === 'frozen' &&
    fence.expiresAt !== undefined &&
    fence.expiresAt > ctx.clock.now()
  ) {
    throw new ModelFrozenError(fence.expiresAt);
  }
}

/**
 * The edit commit. Catch up to the head, plan against that exact state, upload the delta, then
 * put `LOG#<head + 1>` with `attribute_not_exists`: the put either claims the next version or
 * fails because somebody else did, in which case the plan is recomputed from the new head.
 *
 * Because an entry is only ever put at the version after the state it was planned against, the
 * log is a serial history: a read-modify-write with an expected value cannot lose an update,
 * and a plan always sees every earlier hold, edit and model barrier.
 */
export async function commit(
  ctx: ProtocolContext,
  replica: Replica,
  plan: (replica: Replica) => Plan | Promise<Plan>,
  options: CommitOptions = {},
): Promise<CommitResult> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_ATTEMPTS;
  let lastCommitId: string | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    await catchUp(ctx, replica);
    await assertModelOpen(ctx);
    await ensureModelCurrent(ctx, replica);
    const decided = await plan(replica);
    if ('reject' in decided) {
      return { status: 'rejected', reason: decided.reject, version: replica.version };
    }
    const commitId = ctx.newId();
    lastCommitId = commitId;
    const deltaKey = deltaKeyFor(replica.scenarioId, commitId);
    // A crash after this upload leaves an orphan blob that garbage collection removes.
    await retryTransient(() => ctx.blobs.put(deltaKey, JSON.stringify(decided.delta)));
    const item: LogItem = {
      scenarioId: replica.scenarioId,
      version: replica.version + 1,
      commitId,
      kind: decided.kind,
      modelVersion: replica.modelVersion,
      deltaKey,
      at: ctx.clock.now(),
    };
    if ((await putResolved(ctx, item)) === 'won') {
      await applyEntry(ctx, replica, item);
      return { status: 'committed', version: item.version, commitId };
    }
  }
  throw new CommitGaveUpError(`gave up after ${maxAttempts} attempts`, lastCommitId);
}

/**
 * Learns whether a commit id landed, after {@link CommitGaveUpError} or a crash of the caller.
 * Scans the log from `fromVersion`, so pass the version the caller last saw.
 */
export async function findCommit(
  ctx: ProtocolContext,
  scenarioId: string,
  commitId: string,
  fromVersion: number,
): Promise<LogItem | undefined> {
  let after = fromVersion;
  for (;;) {
    const page = await retryTransient(() => ctx.log.listLogItems(scenarioId, after, 500));
    if (page.length === 0) {
      return undefined;
    }
    const found = page.find((item) => item.commitId === commitId);
    if (found !== undefined) {
      return found;
    }
    after = page[page.length - 1]?.version ?? after;
  }
}

/** Uploads the parts of an import once; the entry then lists them. */
export async function uploadImportParts(
  ctx: ProtocolContext,
  scenarioId: string,
  importId: string,
  parts: readonly Delta[],
): Promise<string[]> {
  const keys: string[] = [];
  for (const [index, part] of parts.entries()) {
    const key = `imports/${scenarioId}/${importId}/${index}`;
    await retryTransient(() => ctx.blobs.put(key, JSON.stringify(part)));
    keys.push(key);
  }
  return keys;
}
