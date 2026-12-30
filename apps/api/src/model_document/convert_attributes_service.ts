import { randomUUID } from 'node:crypto';
import type { BlobStore, LogStore } from '../event_log/log_store';
import { changeModel, type ModelChangeOptions } from '../event_log/model_fence';
import {
  encodeAttributeDocument,
  decodeAnyDocument,
  isAttributeDocument,
  ATTRIBUTE_MODEL_POLICY,
  type AttributeModelDocument,
} from './attribute_document';
import {
  conversionSummary,
  convertToAttributes,
  type ConversionReport,
} from './convert_attributes';
import { modelDocumentKey } from './document';
import { validateAttributeDocument } from './validate_attribute_document';
import { ModelBusyError } from '../model/errors';

export interface ConvertAttributesOptions {
  readonly log: LogStore;
  readonly blobs: BlobStore;
  /** Passed to `changeModel` (lease, clock, commit ids). */
  readonly fence?: ModelChangeOptions;
  /** The write id of the new model document's key. */
  readonly newId?: () => string;
  /** How many times to try again when another change wins the head. Default 5. */
  readonly attempts?: number;
}

export type ConvertAttributesResult =
  | {
      readonly status: 'unchanged';
      readonly modelVersion: number;
      readonly reason: 'empty' | 'attribute_format';
    }
  | {
      readonly status: 'converted';
      readonly modelVersion: number;
      readonly summary: string;
      readonly report: ConversionReport;
    };

/**
 * The model change `convert-attributes` (tech spec §4.6, D31): converts the head from the tree
 * format to the attribute format as model version N+1, with the same freeze, prepare and switch
 * steps as every model change. It is a no-op on an empty environment and on a head that is
 * already in the attribute format, so a deploy can run it every time.
 *
 * Cubes, values and holds do not change (intersections already name the leaf members, which are
 * now main items with the same ids), so scenarios are only fenced, never rewritten.
 */
export async function convertToAttributeModel(
  actor: string,
  options: ConvertAttributesOptions,
): Promise<ConvertAttributesResult> {
  const { log, blobs } = options;
  const newId = options.newId ?? randomUUID;
  for (let attempt = 0; attempt < (options.attempts ?? 5); attempt += 1) {
    const head = await log.modelHead();
    if (head.modelKey === undefined) {
      return { status: 'unchanged', modelVersion: head.version, reason: 'empty' };
    }
    const stored = await blobs.get(head.modelKey);
    if (stored === undefined) {
      throw new Error(`the model document ${head.modelKey} is missing`);
    }
    const current = await decodeAnyDocument(head.modelKey, stored, ATTRIBUTE_MODEL_POLICY);
    if (isAttributeDocument(current)) {
      return { status: 'unchanged', modelVersion: head.version, reason: 'attribute_format' };
    }
    const { document, report } = convertToAttributes(current);
    const next: AttributeModelDocument = { ...document, modelVersion: head.version + 1 };
    validateAttributeDocument(next);
    const summary = conversionSummary(report);
    const key = modelDocumentKey(newId());
    const outcome = await changeModel(
      log,
      {
        scenarioIds: current.scenarios.map((scenario) => scenario.id),
        user: actor,
        modelKey: key,
        change: {
          user: actor,
          entity: 'model',
          entityId: null,
          action: 'update',
          summary: { convert: 'attributes', description: summary, report },
        },
        prepare: async () => {
          await blobs.putIfAbsent(key, await encodeAttributeDocument(next));
        },
      },
      options.fence,
    );
    if (outcome.status === 'changed') {
      return { status: 'converted', modelVersion: outcome.epoch, summary, report };
    }
  }
  throw new ModelBusyError();
}
