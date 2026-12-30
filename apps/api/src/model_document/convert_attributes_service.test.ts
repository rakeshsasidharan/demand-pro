import { describe, expect, it } from 'vitest';
import { decodeAnyDocument, isAttributeDocument } from './attribute_document';
import { convertToAttributeModel } from './convert_attributes_service';
import { changeHarness } from './test_support';
import { MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { sealBody } from '../event_log/stored_format';

async function headDocument(
  log: { modelHead(): Promise<{ modelKey?: string }> },
  blobs: { get(key: string): Promise<Uint8Array | undefined> },
) {
  const head = await log.modelHead();
  return decodeAnyDocument('head', (await blobs.get(head.modelKey as string)) as Uint8Array);
}

describe('convertToAttributeModel', () => {
  it('moves the head to the attribute format and leaves cubes and scenarios as they were', async () => {
    const harness = await changeHarness();
    const before = await headDocument(harness.log, harness.blobs);
    const result = await convertToAttributeModel('deploy', harness);
    expect(result.status).toBe('converted');
    const after = await headDocument(harness.log, harness.blobs);
    expect(isAttributeDocument(after)).toBe(true);
    expect(after.modelVersion).toBe(before.modelVersion + 1);
    // The intersections, and so every value and hold keyed by them, are the same.
    expect(after.cubes).toEqual(before.cubes);
    expect(after.scenarios).toEqual(before.scenarios);
    expect((await harness.log.modelHead()).version).toBe(before.modelVersion + 1);
  });

  it('changes nothing the second time', async () => {
    const harness = await changeHarness();
    await convertToAttributeModel('deploy', harness);
    const head = await harness.log.modelHead();
    const second = await convertToAttributeModel('deploy', harness);
    expect(second).toEqual({
      status: 'unchanged',
      modelVersion: head.version,
      reason: 'attribute_format',
    });
    expect(await harness.log.modelHead()).toEqual(head);
  });

  it('does nothing on an environment without a model', async () => {
    const log = new MemoryLogStore({ initialModelVersion: 0 });
    const result = await convertToAttributeModel('deploy', { log, blobs: new MemoryBlobStore() });
    expect(result).toEqual({ status: 'unchanged', modelVersion: 0, reason: 'empty' });
  });

  it('reports a missing document and an unreadable format', async () => {
    const harness = await changeHarness();
    const { modelKey } = await harness.log.modelHead();
    await expect(
      convertToAttributeModel('deploy', { log: harness.log, blobs: new MemoryBlobStore() }),
    ).rejects.toThrow(`the model document ${modelKey as string} is missing`);
    const odd = new MemoryBlobStore();
    await odd.putIfAbsent(modelKey as string, sealBody(new Uint8Array([1, 2, 3])));
    await expect(
      convertToAttributeModel('deploy', { log: harness.log, blobs: odd }),
    ).rejects.toThrow(/format/);
  });
});
