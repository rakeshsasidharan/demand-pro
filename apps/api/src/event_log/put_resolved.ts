import {
  CommitGaveUpError,
  ConditionFailedError,
  TransientStoreError,
  retryTransient,
  type LogItem,
  type ProtocolContext,
} from './types';

/** Did the entry at `item.version` come from this attempt? */
export type Outcome = 'won' | 'lost';

/**
 * Puts `item` and resolves every ambiguous answer through its commit id (tech design 4.4):
 * a failure that is not a clean refusal is settled by reading the slot back. Returns `lost`
 * only when another entry holds the version. Throws {@link CommitGaveUpError} if the slot
 * cannot be read within the retry budget.
 */
export async function putResolved(ctx: ProtocolContext, item: LogItem): Promise<Outcome> {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    try {
      await ctx.log.putLogItem(item);
      return 'won';
    } catch (error) {
      if (error instanceof ConditionFailedError) {
        const existing =
          error.existing ??
          (await retryTransient(() => ctx.log.getLogItem(item.scenarioId, item.version)));
        return existing?.commitId === item.commitId ? 'won' : 'lost';
      }
      if (!(error instanceof TransientStoreError)) {
        throw error;
      }
      // The put may have been applied: look before doing anything else.
      const existing = await retryTransient(() =>
        ctx.log.getLogItem(item.scenarioId, item.version),
      );
      if (existing !== undefined) {
        return existing.commitId === item.commitId ? 'won' : 'lost';
      }
    }
  }
  throw new CommitGaveUpError('the log kept answering ambiguously', item.commitId);
}
