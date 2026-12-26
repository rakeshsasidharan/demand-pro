import type {
  CopyScenario,
  CreateCube,
  CreateDimension,
  CreateLevel,
  CreateMeasure,
  CreateMember,
  CreateScenario,
  CreateWorksheet,
  Dimension,
  GenerateIntersections,
  MeasureDefinition,
  Member,
  ReorderLevels,
  ReorderMembers,
  TimeConfiguration,
  UpdateCube,
  UpdateDimension,
  UpdateMeasure,
  UpdateMember,
  UpdateScenario,
  UpdateWorksheet,
  Worksheet,
} from '@demandpro/domain';
import { randomUUID } from 'node:crypto';
import { baseBlobKey, type BlobStore, type LogStore } from '../event_log/log_store';
import { ModelChangingError } from '../event_log/log_types';
import { changeModel, type ModelChangeOptions } from '../event_log/model_fence';
import { frozenCounts, ValueCounts, type CountSource } from '../event_log/value_counts';
import type { AdminModelService } from '../model/service_types';
import { ModelBusyError } from '../model/errors';
import type { CubeView, GenerateIntersectionsResult } from '../model/service_types';
import type { CopyScenarioResult, ScenarioView } from '../model/service_types';
import type { TimeConfigurationResult } from '../model/service_types';
import type { Mutated } from '../model/service_types';
import * as cubes from './cube_changes';
import * as dimensions from './dimension_changes';
import { encodeDocument, modelDocumentKey } from './document';
import type { ChangeEntry, DocumentChange, NewDocumentScenario } from './document_change';
import type { LoadedModel, ModelCache } from './loaded_model';
import * as measures from './measure_changes';
import type { AggregatorRegistry } from './measure_changes';
import * as members from './member_changes';
import type { ScenarioCopier } from './scenario_copy';
import * as scenarios from './scenario_changes';
import * as time from './time_changes';
import { validateDocument } from './validate_document';
import { transitionNeedsCounts, validateTransition } from './validate_transition';
import * as worksheets from './worksheet_changes';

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
  /** Whether a custom aggregator is registered, for measure checks. Default: none is. */
  readonly isCustomAggregatorRegistered?: AggregatorRegistry;
  /** Writes the base of a copied scenario. Needed by `copyScenario`. */
  readonly copier?: ScenarioCopier;
  /**
   * Called with every scenario of the new model after a change switched, so it can ask for a
   * compaction (design §5.4: a model change drops a request marker). A failure here is ignored:
   * the change is done, and the next trigger compacts instead.
   */
  readonly afterChange?: (scenarioIds: readonly string[]) => Promise<void>;
}

/** The model the head names has no document: nothing has written model version 1 yet. */
export class ModelNotInitialisedError extends Error {
  public constructor(version: number) {
    super(`model version ${String(version)} has no model document`);
    this.name = 'ModelNotInitialisedError';
  }
}

/**
 * The admin changes over the model document (design §5.3, §13.4): the same methods, results and
 * errors as the PostgreSQL `ModelService`. Each method computes model N+1 in memory from model N and runs it through the
 * model-change fence: the scenarios are frozen, the document is validated, the value guards
 * read the frozen counts, document N+1 is written under a fresh key and one transaction moves
 * `MODEL/HEAD` with the change record. A change that is rejected, or that changes nothing,
 * leaves the head and every scenario as they were.
 */
export class ModelChangeService implements AdminModelService {
  private readonly newId: () => string;
  private readonly isRegistered: AggregatorRegistry;

  public constructor(private readonly options: ModelChangeServiceOptions) {
    this.newId = options.newId ?? randomUUID;
    this.isRegistered = options.isCustomAggregatorRegistered ?? (() => false);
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

  // Time
  public updateTimeConfiguration(
    actor: string,
    input: TimeConfiguration,
  ): Promise<Mutated<TimeConfigurationResult>> {
    return this.run(actor, (model) => time.updateTimeConfiguration(model, input));
  }

  // Cubes and intersections
  public createCube(actor: string, input: CreateCube): Promise<Mutated<CubeView>> {
    return this.run(actor, (model) => cubes.createCube(model, input));
  }
  public updateCube(actor: string, id: string, input: UpdateCube): Promise<Mutated<CubeView>> {
    return this.run(actor, (model) => cubes.updateCube(model, id, input));
  }
  public deleteCube(actor: string, id: string): Promise<Mutated<null>> {
    return this.run(actor, (model) => cubes.deleteCube(model, id));
  }
  public generateIntersections(
    actor: string,
    cubeId: string,
    input: GenerateIntersections,
  ): Promise<Mutated<GenerateIntersectionsResult>> {
    return this.run(actor, (model) => cubes.generateIntersections(model, cubeId, input));
  }

  // Measures
  public createMeasure(actor: string, input: CreateMeasure): Promise<Mutated<MeasureDefinition>> {
    return this.run(actor, (model) => measures.createMeasure(model, input, this.isRegistered));
  }
  public updateMeasure(
    actor: string,
    id: string,
    input: UpdateMeasure,
  ): Promise<Mutated<MeasureDefinition>> {
    return this.run(actor, (model) => measures.updateMeasure(model, id, input, this.isRegistered));
  }
  public deleteMeasure(actor: string, id: string): Promise<Mutated<null>> {
    return this.run(actor, (model) => measures.deleteMeasure(model, id));
  }

  // Worksheets
  public createWorksheet(actor: string, input: CreateWorksheet): Promise<Mutated<Worksheet>> {
    return this.run(actor, (model) => worksheets.createWorksheet(model, input));
  }
  public updateWorksheet(
    actor: string,
    id: string,
    input: UpdateWorksheet,
  ): Promise<Mutated<Worksheet>> {
    return this.run(actor, (model) => worksheets.updateWorksheet(model, id, input));
  }
  public deleteWorksheet(actor: string, id: string): Promise<Mutated<null>> {
    return this.run(actor, (model) => worksheets.deleteWorksheet(model, id));
  }

  // Scenarios
  public createScenario(actor: string, input: CreateScenario): Promise<Mutated<ScenarioView>> {
    return this.run(actor, (model) => scenarios.createScenario(model, input));
  }
  public updateScenario(
    actor: string,
    id: string,
    input: UpdateScenario,
  ): Promise<Mutated<ScenarioView>> {
    return this.run(actor, (model) => scenarios.updateScenario(model, id, input));
  }
  public copyScenario(
    actor: string,
    sourceId: string,
    input: CopyScenario,
  ): Promise<Mutated<CopyScenarioResult>> {
    return this.run(actor, (model) => scenarios.copyScenario(model, sourceId, input));
  }

  /**
   * The base of a copied scenario, from its source at the frozen version (§15.4): the source's
   * own base when it is at that version, which moves no data, else a fresh one under `blobKey`.
   */
  private async copy<T>(
    created: NewDocumentScenario<T>,
    frozenAt: ReadonlyMap<string, number>,
    blobKey: string,
    fallback: { result: T; change: ChangeEntry },
  ): Promise<{ completed: { result: T; change: ChangeEntry }; blobKey: string }> {
    const { copier } = this.options;
    const sourceId = created.copyFrom as string;
    const version = frozenAt.get(sourceId);
    if (copier === undefined || version === undefined) {
      throw new Error(
        copier === undefined
          ? 'copying a scenario needs a scenario copier'
          : `scenario ${sourceId} was not frozen by this change`,
      );
    }
    const reused = await copier.reuse?.(sourceId, version);
    if (reused !== undefined) {
      return {
        completed: created.complete?.(reused.copied) ?? fallback,
        blobKey: reused.blobKey,
      };
    }
    const copied = await copier.copy(sourceId, version, blobKey);
    return { completed: created.complete?.(copied) ?? fallback, blobKey };
  }

  /**
   * Applies a change that is not one of the named admin changes, such as a members or
   * intersections import: `compute` is a pure function of the current model (design §13.4). It
   * runs again on the model that won when another change takes the head first, so it must
   * recompute, not remember. Everything else (freeze, guards, validation, the switch) is the
   * same as for every other change.
   */
  public apply<T>(
    actor: string,
    compute: (model: LoadedModel) => DocumentChange<T>,
  ): Promise<Mutated<T>> {
    return this.run(actor, compute);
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
      const created = computed.newScenario;
      if (created?.copyFrom !== undefined) {
        // Fold the source's log into a base before it is frozen, so the copy can start from that
        // base. A failure only costs the hold the fresh base needs (design §15.4).
        await this.options.copier?.compact?.(created.copyFrom).catch(() => undefined);
      }
      const copyKey =
        created?.copyFrom === undefined
          ? undefined
          : baseBlobKey(created.scenarioId, version + 1, 1, this.newId());
      let outcome;
      try {
        outcome = await changeModel(
          log,
          {
            scenarioIds: before.document.scenarios.map((scenario) => scenario.id),
            newScenarios:
              created === undefined
                ? []
                : [
                    {
                      scenarioId: created.scenarioId,
                      ...(copyKey === undefined
                        ? {}
                        : { blobKey: (prepared: Prepared<T>) => prepared.blobKey ?? copyKey }),
                    },
                  ],
            user: actor,
            modelKey: key,
            change: (prepared: Prepared<T>) => ({ user: actor, ...prepared.change }),
            prepare: async (frozenAt): Promise<Prepared<T>> => {
              // The guard answers first, with today's message and blocking data; the validators
              // then catch anything it does not name.
              let counts: ValueCounts | undefined;
              if (computed.guard !== undefined) {
                counts = await frozenCounts(log, blobs, countSource, frozenAt);
                computed.guard(counts);
              }
              const after = validateDocument(document);
              counts ??= transitionNeedsCounts(before, after)
                ? await frozenCounts(log, blobs, countSource, frozenAt)
                : new ValueCounts();
              validateTransition(before, after, counts);
              let completed = { result: computed.result, change: computed.change as ChangeEntry };
              let blobKey: string | undefined;
              if (created?.copyFrom !== undefined && copyKey !== undefined) {
                const copied = await this.copy(created, frozenAt, copyKey, completed);
                completed = copied.completed;
                blobKey = copied.blobKey;
              }
              await blobs.putIfAbsent(key, await encodeDocument(after.document));
              return { model: after, ...completed, ...(blobKey === undefined ? {} : { blobKey }) };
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
        cache.put(outcome.result.model);
        await this.options
          .afterChange?.(outcome.result.model.document.scenarios.map((scenario) => scenario.id))
          .catch(() => undefined);
        return { data: outcome.result.result, modelVersion: outcome.epoch };
      }
    }
    throw new ModelBusyError();
  }
}

/** What `prepare` hands to the switch: the validated model, and the result and change record. */
interface Prepared<T> {
  readonly model: LoadedModel;
  readonly result: T;
  readonly change: ChangeEntry;
  /** The base a copied scenario starts from: the one written for it, or the source's own. */
  readonly blobKey?: string;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
