import type {
  CreateDimension,
  CreateLevel,
  CreateMember,
  Dimension,
  Member,
  ReorderLevels,
  ReorderMembers,
  UpdateDimension,
  UpdateMember,
} from '@demandpro/domain';
import { randomUUID } from 'node:crypto';
import type { BlobStore, LogStore } from '../event_log/log_store';
import { ModelChangingError } from '../event_log/log_types';
import { changeModel, type ModelChangeOptions } from '../event_log/model_fence';
import { frozenCounts, ValueCounts, type CountSource } from '../event_log/value_counts';
import { ModelBusyError } from '../model/errors';
import type { Mutated } from '../model/transaction';
import * as dimensions from './dimension_changes';
import { encodeDocument, modelDocumentKey } from './document';
import type { DocumentChange } from './document_change';
import type { LoadedModel, ModelCache } from './loaded_model';
import * as members from './member_changes';
import { validateDocument } from './validate_document';
import { transitionNeedsCounts, validateTransition } from './validate_transition';

/**
 * How often a change is tried when another change wins the head first or holds the scenarios.
 * Admin changes are rare, so a few short waits settle almost every race.
 */
export const MODEL_CHANGE_ATTEMPTS = 5;
/** The first wait before trying again; each later wait doubles it. */
export const DEFAULT_RETRY_DELAY_MS = 100;

export interface ModelChangeServiceOptions {
  readonly log: LogStore;
  readonly blobs: BlobStore;
  readonly cache: ModelCache;
  /** Where the value counts live in the scenario payloads, for the D16 guards. */
  readonly countSource: CountSource;
  /** Passed to every `changeModel` (lease, clock, commit ids). */
  readonly fence?: ModelChangeOptions;
  /** The write id of each new model document key. */
  readonly newId?: () => string;
  /** The first wait before trying again. Default {@link DEFAULT_RETRY_DELAY_MS}. */
  readonly retryDelayMs?: number;
}

/** The model the head names has no document: nothing has written model version 1 yet. */
export class ModelNotInitialisedError extends Error {
  public constructor(version: number) {
    super(`model version ${String(version)} has no model document`);
    this.name = 'ModelNotInitialisedError';
  }
}

/**
 * The admin changes to dimensions, levels and members over the model document (design §5.3,
 * §13.4). Each method computes model N+1 in memory from model N and runs it through the
 * model-change fence: the scenarios are frozen, the document is validated, the value guards
 * read the frozen counts, document N+1 is written under a fresh key and one transaction moves
 * `MODEL/HEAD` with the change record. A change that is rejected, or that changes nothing,
 * leaves the head and every scenario as they were.
 */
export class ModelChangeService {
  private readonly newId: () => string;

  public constructor(private readonly options: ModelChangeServiceOptions) {
    this.newId = options.newId ?? randomUUID;
  }

  /** The current model, from the cache. */
  public async current(): Promise<LoadedModel> {
    const head = await this.options.log.modelHead();
    if (head.modelKey === undefined) {
      throw new ModelNotInitialisedError(head.version);
    }
    return this.options.cache.get(head.version, head.modelKey);
  }

  // Dimensions and levels
  public createDimension(actor: string, input: CreateDimension): Promise<Mutated<Dimension>> {
    return this.run(actor, (model) => dimensions.createDimension(model, input));
  }
  public updateDimension(
    actor: string,
    id: string,
    input: UpdateDimension,
  ): Promise<Mutated<Dimension>> {
    return this.run(actor, (model) => dimensions.updateDimension(model, id, input));
  }
  public deleteDimension(actor: string, id: string): Promise<Mutated<null>> {
    return this.run(actor, (model) => dimensions.deleteDimension(model, id));
  }
  public addLevel(
    actor: string,
    dimensionId: string,
    input: CreateLevel,
  ): Promise<Mutated<Dimension>> {
    return this.run(actor, (model) => dimensions.addLevel(model, dimensionId, input));
  }
  public renameLevel(
    actor: string,
    dimensionId: string,
    levelId: string,
    name: string,
  ): Promise<Mutated<Dimension>> {
    return this.run(actor, (model) => dimensions.renameLevel(model, dimensionId, levelId, name));
  }
  public deleteLevel(
    actor: string,
    dimensionId: string,
    levelId: string,
  ): Promise<Mutated<Dimension>> {
    return this.run(actor, (model) => dimensions.deleteLevel(model, dimensionId, levelId));
  }
  public reorderLevels(
    actor: string,
    dimensionId: string,
    input: ReorderLevels,
  ): Promise<Mutated<Dimension>> {
    return this.run(actor, (model) => dimensions.reorderLevels(model, dimensionId, input));
  }

  // Members
  public createMember(
    actor: string,
    dimensionId: string,
    input: CreateMember,
  ): Promise<Mutated<Member>> {
    return this.run(actor, (model) => members.createMember(model, dimensionId, input));
  }
  public updateMember(
    actor: string,
    dimensionId: string,
    memberId: string,
    input: UpdateMember,
  ): Promise<Mutated<Member>> {
    return this.run(actor, (model) => members.updateMember(model, dimensionId, memberId, input));
  }
  public reorderMembers(
    actor: string,
    dimensionId: string,
    input: ReorderMembers,
  ): Promise<Mutated<{ memberIds: string[] }>> {
    return this.run(actor, (model) => members.reorderMembers(model, dimensionId, input));
  }
  public deleteMember(
    actor: string,
    dimensionId: string,
    memberId: string,
    cascade = false,
  ): Promise<Mutated<{ deletedMembers: number; deletedIntersections: number }>> {
    return this.run(actor, (model) => members.deleteMember(model, dimensionId, memberId, cascade));
  }

  /**
   * Computes the change on the current model and switches to its result. When another change
   * wins the head first, the change is computed again on the model that won, so its checks
   * always see the model it replaces.
   */
  private async run<T>(
    actor: string,
    compute: (model: LoadedModel) => DocumentChange<T>,
  ): Promise<Mutated<T>> {
    const { log, blobs, cache, countSource } = this.options;
    for (let attempt = 0; attempt < MODEL_CHANGE_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await wait((this.options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS) * 2 ** (attempt - 1));
      }
      const before = await this.current();
      const version = before.document.modelVersion;
      const computed = compute(before);
      if (computed.change === undefined) {
        return { data: computed.result, modelVersion: version };
      }
      const key = modelDocumentKey(this.newId());
      const document = { ...computed.document, modelVersion: version + 1 };
      let outcome;
      try {
        outcome = await changeModel(
          log,
          {
            scenarioIds: before.document.scenarios.map((scenario) => scenario.id),
            user: actor,
            modelKey: key,
            change: { user: actor, ...computed.change },
            prepare: async (frozenAt) => {
              const after = validateDocument(document);
              const counts =
                computed.guard !== undefined || transitionNeedsCounts(before, after)
                  ? await frozenCounts(log, blobs, countSource, frozenAt)
                  : new ValueCounts();
              computed.guard?.(counts);
              validateTransition(before, after, counts);
              await blobs.putIfAbsent(key, await encodeDocument(after.document));
              return after;
            },
          },
          this.options.fence,
        );
      } catch (error) {
        if (error instanceof ModelChangingError) {
          // Another change holds a scenario: it either lands or thaws within its lease.
          continue;
        }
        throw error;
      }
      if (outcome.status === 'changed') {
        cache.put(outcome.result);
        return { data: computed.result, modelVersion: outcome.epoch };
      }
    }
    throw new ModelBusyError();
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
