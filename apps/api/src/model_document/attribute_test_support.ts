import { MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { sealBody } from '../event_log/stored_format';
import { cellCountSource, cellMachine, genesis } from '../event_log/test_support';
import { cellKey } from '../event_log/test_support';
import { AttributeModelChangeService } from './attribute_change_service';
import { encodeAttributeDocument, type AttributeModelDocument } from './attribute_document';
import { convertToAttributes } from './convert_attributes';
import { modelDocumentKey } from './document';
import { replicaCopier } from './scenario_copy';
import { buildDemoDocument } from './test_support';

export interface AttributeHarness {
  readonly service: AttributeModelChangeService;
  readonly log: MemoryLogStore;
  readonly blobs: MemoryBlobStore;
  readonly document: AttributeModelDocument;
  readonly scenarioId: string;
}

/**
 * Model version 1 in the attribute format on the memory stores: the converted demo model under
 * its key, and each scenario started from a cell-machine base holding `counts` (measure,
 * intersection, non-null cells, one per week).
 */
export async function attributeHarness(
  counts: readonly (readonly [string, string, number])[] = [],
  document: AttributeModelDocument = convertToAttributes(buildDemoDocument()).document,
): Promise<AttributeHarness> {
  const log = new MemoryLogStore({ initialModelVersion: 0 });
  const blobs = new MemoryBlobStore();
  const modelKey = modelDocumentKey('v1');
  await blobs.putIfAbsent(modelKey, await encodeAttributeDocument(document));
  const entries = [];
  for (const scenario of document.scenarios) {
    const baseKey = `bases/${scenario.id}`;
    const cells = new Map<string, number>();
    for (const [measureId, intersectionId, count] of counts) {
      for (let week = 0; week < count; week += 1) {
        cells.set(cellKey(measureId, intersectionId, `w${String(week)}`), week + 1);
      }
    }
    const intersections = new Set(document.cubes.flatMap((cube) => cube.intersections.ids));
    await blobs.putIfAbsent(baseKey, sealBody(cellMachine.encode({ cells, intersections })));
    entries.push({ ...genesis(scenario.id, 1, baseKey), modelKey });
  }
  await log.switchModel({ expectedHead: 0, nextHead: { version: 1, modelKey }, entries });
  let writes = 0;
  const service = new AttributeModelChangeService({
    log,
    blobs,
    countSource: cellCountSource,
    newId: () => `a${String((writes += 1))}`,
    copier: replicaCopier(log, blobs, cellMachine, (state) => ({
      copiedValues: state.cells.size,
      copiedHolds: 0,
    })),
  });
  return { service, log, blobs, document, scenarioId: document.scenarios[0]!.id };
}
