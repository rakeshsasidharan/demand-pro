import { MemoryReasonStore } from './cells/reason_store';
import type { DocumentStores } from './document_app';
import { MemoryAuditStore, MemoryBlobStore, MemoryLogStore } from './event_log/memory_stores';
import { genesis } from './event_log/test_support';
import { MemoryImportJobStore } from './import_pipeline/memory_job_store';
import {
  encodeAttributeDocument,
  isAttributeDocument,
  type AnyModelDocument,
} from './model_document/attribute_document';
import { encodeDocument, modelDocumentKey } from './model_document/document';
import { buildDemoDocument } from './model_document/test_support';

/**
 * The stores of the backend in memory, with model version 1 of a document (in either format)
 * and its scenarios.
 */
export async function memoryStores(
  document: AnyModelDocument = buildDemoDocument(),
): Promise<DocumentStores & { readonly log: MemoryLogStore; readonly blobs: MemoryBlobStore }> {
  const log = new MemoryLogStore({ initialModelVersion: 0 });
  const blobs = new MemoryBlobStore();
  const modelKey = modelDocumentKey('v1');
  await blobs.putIfAbsent(
    modelKey,
    isAttributeDocument(document)
      ? await encodeAttributeDocument(document)
      : await encodeDocument(document),
  );
  await log.switchModel({
    expectedHead: 0,
    nextHead: { version: document.modelVersion, modelKey },
    entries: document.scenarios.map((scenario) => ({
      ...genesis(scenario.id, document.modelVersion),
      modelKey,
    })),
  });
  return {
    log,
    blobs,
    audit: new MemoryAuditStore(),
    reasons: new MemoryReasonStore(),
    jobs: new MemoryImportJobStore(),
  };
}
