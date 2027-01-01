import { randomUUID } from 'node:crypto';
import type {
  AttributeDimensionView,
  AttributeMeasure,
  AttributeValueView,
  AttributeWorksheet,
  CopyScenario,
  CreateAttribute,
  CreateAttributeDimension,
  CreateAttributeMeasure,
  CreateAttributeValue,
  CreateAttributeWorksheet,
  CreateCube,
  CreateMainItem,
  CreateScenario,
  GenerateIntersections,
  MainItemView,
  TimeConfiguration,
  UpdateAttribute,
  UpdateAttributeDimension,
  UpdateAttributeMeasure,
  UpdateAttributeValue,
  UpdateAttributeWorksheet,
  UpdateCube,
  UpdateMainItem,
  UpdateScenario,
} from '@demandpro/domain';
import type { ImportReport } from '../import/report';
import { baseBlobKey, type BlobStore, type LogStore } from '../event_log/log_store';
import { changeModel, type ModelChangeOptions } from '../event_log/model_fence';
import { frozenCounts, type CountSource } from '../event_log/value_counts';
import { ModelBusyError, ModelError, ModelValidationError } from '../model/errors';
import type {
  CopyScenarioResult,
  CubeView,
  GenerateIntersectionsResult,
  ScenarioView,
  TimeConfigurationResult,
} from '../model/service_types';
import {
  encodeAttributeDocument,
  isAttributeDocument,
  type AttributeModelDocument,
} from './attribute_document';
import * as changes from './attribute_changes';
import type { AttributeChange } from './attribute_changes';
import * as model from './attribute_model_changes';
import { modelDocumentKey } from './document';
import type { ChangeEntry } from './document_change';
import { importMainItems } from './items_import';
import * as values from './value_changes';
import { importAttributeValues } from './values_import';
import { HeadDocuments } from './loaded_model';
import type { AggregatorRegistry } from './measure_changes';
import { copyBase, type ScenarioCopier } from './scenario_copy';
import {
  validateAttributeDocument,
  validateAttributeTransition,
} from './validate_attribute_document';

export interface AttributeChangeServiceOptions {
  readonly log: LogStore;
  readonly blobs: BlobStore;
  /** Where the value counts live in the scenario payloads, for the D16 guards. */
  readonly countSource: CountSource;
  readonly fence?: ModelChangeOptions;
  readonly newId?: () => string;
  /** How many times to try again when another change wins the head. Default 5. */
  readonly attempts?: number;
  /** The decoded head documents; default a cache of its own over `log` and `blobs`. */
  readonly documents?: HeadDocuments;
  /** Writes the base of a copied scenario. Needed by `copyScenario`. */
  readonly copier?: ScenarioCopier;
  /** Whether a custom aggregator is registered, for measure checks. Default: none is. */
  readonly isCustomAggregatorRegistered?: AggregatorRegistry;
}

export interface Mutated<T> {
  readonly data: T;
  readonly modelVersion: number;
}

/** The model is still in the tree format: convert it first (`pnpm convert:attributes`). */
export class ModelNotConvertedError extends ModelError {
  public constructor() {
    super(
      409,
      'model_not_converted',
      'The model is still in the tree format; convert it to attribute dimensions first',
    );
    this.name = 'ModelNotConvertedError';
  }
}

/**
 * The admin changes on the attribute document (tech spec §4.5): the same three steps as every
 * model change (freeze, prepare, switch). `prepare` validates the document, runs the D16
 * transition rules and value guards, and writes document N+1 under a fresh key.
 */
export class AttributeModelChangeService {
  private readonly newId: () => string;
  private readonly isRegistered: AggregatorRegistry;
  /** The head document, shared with the routes that pick a format by it. */
  public readonly documents: HeadDocuments;

  public constructor(private readonly options: AttributeChangeServiceOptions) {
    this.newId = options.newId ?? randomUUID;
    this.isRegistered = options.isCustomAggregatorRegistered ?? (() => false);
    this.documents = options.documents ?? new HeadDocuments(options.log, options.blobs);
  }

  /** The head document, which must be in the attribute format. */
  public async current(): Promise<{ document: AttributeModelDocument; version: number }> {
    const head = await this.documents.current();
    if (head === undefined) {
      throw new ModelValidationError('The environment has no model yet');
    }
    if (!isAttributeDocument(head.document)) {
      throw new ModelNotConvertedError();
    }
    return { document: head.document, version: head.version };
  }

  // Dimensions
  public createDimension(actor: string, input: CreateAttributeDimension) {
    return this.run<AttributeDimensionView>(actor, (d) => changes.createDimension(d, input));
  }
  public updateDimension(actor: string, id: string, input: UpdateAttributeDimension) {
    return this.run<AttributeDimensionView>(actor, (d) => changes.updateDimension(d, id, input));
  }
  public deleteDimension(actor: string, id: string) {
    return this.run<null>(actor, (d) => changes.deleteDimension(d, id));
  }
  // Attributes
  public createAttribute(actor: string, dimensionId: string, input: CreateAttribute) {
    return this.run<AttributeDimensionView>(actor, (d) =>
      changes.createAttribute(d, dimensionId, input),
    );
  }
  public updateAttribute(actor: string, dimensionId: string, id: string, input: UpdateAttribute) {
    return this.run<AttributeDimensionView>(actor, (d) =>
      changes.updateAttribute(d, dimensionId, id, input),
    );
  }
  public deleteAttribute(actor: string, dimensionId: string, id: string) {
    return this.run<AttributeDimensionView>(actor, (d) =>
      changes.deleteAttribute(d, dimensionId, id),
    );
  }
  // Attribute values
  public createValue(
    actor: string,
    dimensionId: string,
    attributeId: string,
    input: CreateAttributeValue,
  ) {
    return this.run<AttributeValueView>(actor, (d) =>
      values.createValue(d, dimensionId, attributeId, input),
    );
  }
  public updateValue(
    actor: string,
    dimensionId: string,
    attributeId: string,
    valueId: string,
    input: UpdateAttributeValue,
  ) {
    return this.run<AttributeValueView>(actor, (d) =>
      values.updateValue(d, dimensionId, attributeId, valueId, input),
    );
  }
  public deleteValue(actor: string, dimensionId: string, attributeId: string, valueId: string) {
    return this.run<null>(actor, (d) => values.deleteValue(d, dimensionId, attributeId, valueId));
  }

  /** Imports one attribute's value file (§5). A file with problems changes nothing and reports them. */
  public importAttributeValues(
    actor: string,
    dimensionId: string,
    attributeId: string,
    text: string,
    fileName?: string,
    maxIssues?: number,
  ): Promise<Mutated<ImportReport>> {
    return this.run<ImportReport>(actor, (document) => {
      const { document: next, report } = importAttributeValues(
        document,
        dimensionId,
        attributeId,
        text,
        fileName,
        maxIssues,
      );
      const changed = report.ok && next !== document;
      return {
        result: report,
        document: next,
        change: changed
          ? {
              entity: 'attribute',
              entityId: attributeId,
              action: 'update',
              summary: { import: 'attribute_values', dimensionId, ...report.stats },
            }
          : undefined,
      };
    });
  }

  // Main items
  public createMainItem(actor: string, dimensionId: string, input: CreateMainItem) {
    return this.run<MainItemView>(actor, (d) => changes.createMainItem(d, dimensionId, input));
  }
  public updateMainItem(actor: string, dimensionId: string, id: string, input: UpdateMainItem) {
    return this.run<MainItemView>(actor, (d) => changes.updateMainItem(d, dimensionId, id, input));
  }
  public deleteMainItem(actor: string, dimensionId: string, id: string) {
    return this.run<{ deletedIntersections: number }>(actor, (d) =>
      changes.deleteMainItem(d, dimensionId, id),
    );
  }

  /** Imports a main items file (§5). A file with problems changes nothing and reports them. */
  public importMainItems(
    actor: string,
    dimensionId: string,
    text: string,
    fileName?: string,
    maxIssues?: number,
  ): Promise<Mutated<ImportReport>> {
    return this.run<ImportReport>(actor, (document) => {
      const { document: next, report } = importMainItems(
        document,
        dimensionId,
        text,
        fileName,
        maxIssues,
      );
      const changed = report.ok && next !== document;
      return {
        result: report,
        document: next,
        change: changed
          ? {
              entity: 'dimension',
              entityId: dimensionId,
              action: 'update',
              summary: { import: 'items', ...report.stats },
            }
          : undefined,
      };
    });
  }

  // Time
  public updateTimeConfiguration(actor: string, input: TimeConfiguration) {
    return this.run<TimeConfigurationResult>(actor, (d) => model.updateTimeConfiguration(d, input));
  }
  // Cubes and intersections
  public createCube(actor: string, input: CreateCube) {
    return this.run<CubeView>(actor, (d) => model.createCube(d, input));
  }
  public updateCube(actor: string, id: string, input: UpdateCube) {
    return this.run<CubeView>(actor, (d) => model.updateCube(d, id, input));
  }
  public deleteCube(actor: string, id: string) {
    return this.run<null>(actor, (d) => model.deleteCube(d, id));
  }
  public generateIntersections(actor: string, cubeId: string, input: GenerateIntersections) {
    return this.run<GenerateIntersectionsResult>(actor, (d) =>
      model.generateIntersections(d, cubeId, input),
    );
  }
  // Measures
  public createMeasure(actor: string, input: CreateAttributeMeasure) {
    return this.run<AttributeMeasure>(actor, (d) =>
      model.createMeasure(d, input, this.isRegistered),
    );
  }
  public updateMeasure(actor: string, id: string, input: UpdateAttributeMeasure) {
    return this.run<AttributeMeasure>(actor, (d) =>
      model.updateMeasure(d, id, input, this.isRegistered),
    );
  }
  public deleteMeasure(actor: string, id: string) {
    return this.run<null>(actor, (d) => model.deleteMeasure(d, id));
  }
  // Worksheets
  public createWorksheet(actor: string, input: CreateAttributeWorksheet) {
    return this.run<AttributeWorksheet>(actor, (d) => model.createWorksheet(d, input));
  }
  public updateWorksheet(actor: string, id: string, input: UpdateAttributeWorksheet) {
    return this.run<AttributeWorksheet>(actor, (d) => model.updateWorksheet(d, id, input));
  }
  public deleteWorksheet(actor: string, id: string) {
    return this.run<null>(actor, (d) => model.deleteWorksheet(d, id));
  }
  // Scenarios
  public createScenario(actor: string, input: CreateScenario) {
    return this.run<ScenarioView>(actor, (d) => model.createScenario(d, input));
  }
  public updateScenario(actor: string, id: string, input: UpdateScenario) {
    return this.run<ScenarioView>(actor, (d) => model.updateScenario(d, id, input));
  }
  public deleteScenario(actor: string, id: string) {
    return this.run<null>(actor, (d) => model.deleteScenario(d, id));
  }
  public copyScenario(actor: string, sourceId: string, input: CopyScenario) {
    return this.run<CopyScenarioResult>(actor, (d) => model.copyScenario(d, sourceId, input));
  }

  /**
   * Computes the change on the head and switches to its result. When another change wins the
   * head first, it is computed again on the model that won. A change that creates a scenario
   * adds its genesis to the switch; a copy's genesis names the base written in `prepare` from the
   * source at its frozen version (§15.4).
   */
  public async run<T>(
    actor: string,
    compute: (document: AttributeModelDocument) => AttributeChange<T>,
  ): Promise<Mutated<T>> {
    const { log, blobs, countSource } = this.options;
    for (let attempt = 0; attempt < (this.options.attempts ?? 5); attempt += 1) {
      const { document: before, version } = await this.current();
      const computed = compute(before);
      if (computed.change === undefined) {
        return { data: computed.result, modelVersion: version };
      }
      const next: AttributeModelDocument = { ...computed.document, modelVersion: version + 1 };
      const key = modelDocumentKey(this.newId());
      const created = computed.newScenario;
      if (created?.copyFrom !== undefined) {
        // Fold the source's log into a base before it is frozen, so the copy can start from that
        // base. A failure only costs the hold the fresh base needs (§15.4).
        await this.options.copier?.compact?.(created.copyFrom).catch(() => undefined);
      }
      const copyKey =
        created?.copyFrom === undefined
          ? undefined
          : baseBlobKey(created.scenarioId, version + 1, 1, this.newId());
      const outcome = await changeModel(
        log,
        {
          scenarioIds: before.scenarios.map((scenario) => scenario.id),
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
            if (computed.guard !== undefined) {
              computed.guard(await frozenCounts(log, blobs, countSource, frozenAt));
            }
            // The transition rules answer first, with the data that blocks a delete (D16); the
            // document rules then catch anything they do not name.
            validateAttributeTransition(before, next);
            validateAttributeDocument(next);
            let completed = { result: computed.result, change: computed.change as ChangeEntry };
            let blobKey: string | undefined;
            if (created?.copyFrom !== undefined && copyKey !== undefined) {
              const copied = await copyBase(
                this.options.copier,
                created,
                frozenAt,
                copyKey,
                completed,
              );
              completed = copied.completed;
              blobKey = copied.blobKey;
            }
            await blobs.putIfAbsent(key, await encodeAttributeDocument(next));
            this.documents.put(key, next);
            return { ...completed, ...(blobKey === undefined ? {} : { blobKey }) };
          },
        },
        this.options.fence,
      );
      if (outcome.status === 'changed') {
        return { data: outcome.result.result, modelVersion: outcome.epoch };
      }
    }
    throw new ModelBusyError();
  }
}

/** What `prepare` hands to the switch: the result and change record, and a copy's base. */
interface Prepared<T> {
  readonly result: T;
  readonly change: ChangeEntry;
  /** The base a copied scenario starts from: the one written for it, or the source's own. */
  readonly blobKey?: string;
}
