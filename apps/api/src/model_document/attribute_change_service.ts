import { randomUUID } from 'node:crypto';
import type {
  AttributeDimensionView,
  CreateAttribute,
  CreateAttributeDimension,
  CreateMainItem,
  MainItemView,
  UpdateAttribute,
  UpdateAttributeDimension,
  UpdateMainItem,
} from '@demandpro/domain';
import type { ImportReport } from '../import/report';
import type { BlobStore, LogStore } from '../event_log/log_store';
import { changeModel, type ModelChangeOptions } from '../event_log/model_fence';
import { frozenCounts, type CountSource } from '../event_log/value_counts';
import { ModelBusyError, ModelError, ModelValidationError } from '../model/errors';
import {
  encodeAttributeDocument,
  isAttributeDocument,
  type AttributeModelDocument,
} from './attribute_document';
import * as changes from './attribute_changes';
import type { AttributeChange } from './attribute_changes';
import { modelDocumentKey } from './document';
import { importMainItems } from './items_import';
import { HeadDocuments } from './loaded_model';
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
  /** The head document, shared with the routes that pick a format by it. */
  public readonly documents: HeadDocuments;

  public constructor(private readonly options: AttributeChangeServiceOptions) {
    this.newId = options.newId ?? randomUUID;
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

  /**
   * Computes the change on the head and switches to its result. When another change wins the
   * head first, it is computed again on the model that won.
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
      const outcome = await changeModel(
        log,
        {
          scenarioIds: before.scenarios.map((scenario) => scenario.id),
          user: actor,
          modelKey: key,
          change: { user: actor, ...computed.change },
          prepare: async (frozenAt) => {
            if (computed.guard !== undefined) {
              computed.guard(await frozenCounts(log, blobs, countSource, frozenAt));
            }
            // The transition rules answer first, with the data that blocks a delete (D16); the
            // document rules then catch anything they do not name.
            validateAttributeTransition(before, next);
            validateAttributeDocument(next);
            await blobs.putIfAbsent(key, await encodeAttributeDocument(next));
            this.documents.put(key, next);
            return computed.result;
          },
        },
        this.options.fence,
      );
      if (outcome.status === 'changed') {
        return { data: outcome.result, modelVersion: outcome.epoch };
      }
    }
    throw new ModelBusyError();
  }
}
