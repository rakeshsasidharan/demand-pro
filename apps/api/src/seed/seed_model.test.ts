import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MemoryReasonStore } from '../cells/reason_store';
import type { DocumentStores } from '../document_app';
import { MemoryAuditStore, MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { FIXTURE_DIRECTORY } from '../import_pipeline/test_support';
import { MemoryImportJobStore } from '../import_pipeline/memory_job_store';
import { DocumentReadService } from '../model_document/document_read_service';
import type { ModelDocument } from '../model_document/document';
import { ModelCache } from '../model_document/loaded_model';
import { decodeAnyDocument, isAttributeDocument } from '../model_document/attribute_document';
import { validateAttributeDocument } from '../model_document/validate_attribute_document';
import { seedDemoModel } from './seed_model';

const HARDWARE_DIRECTORY = fileURLToPath(
  new URL('../../../../tools/datagen/fixtures/hardware/', import.meta.url),
);

function emptyStores(initialModelVersion: number): DocumentStores {
  return {
    log: new MemoryLogStore({ initialModelVersion }),
    blobs: new MemoryBlobStore(),
    audit: new MemoryAuditStore(),
    reasons: new MemoryReasonStore(),
    jobs: new MemoryImportJobStore(),
  };
}

describe('seedDemoModel', () => {
  it.each([0, 1])(
    'writes the model document, the bases and a worksheet into an empty environment (initial version %i)',
    async (initial) => {
      const stores = emptyStores(initial);
      const summary = await seedDemoModel(stores, { directory: FIXTURE_DIRECTORY });
      expect(summary.seeded).toBe(true);
      expect(summary.scenarios).toBeGreaterThan(0);
      expect(summary.intersections).toBeGreaterThan(0);
      expect(summary.values).toBeGreaterThan(0);

      const read = new DocumentReadService({
        log: stores.log,
        cache: new ModelCache(stores.blobs),
      });
      const model = await read.getModel();
      expect(model.modelVersion).toBeGreaterThan(initial + 1);
      expect(model.cubes.length).toBeGreaterThan(0);
      const { worksheets } = await read.listWorksheets();
      expect(worksheets.map((worksheet) => worksheet.name)).toEqual(['Demand review']);
      // Every scenario's log starts from its genesis and has moved on with the imports.
      const scenarios = model.scenarios;
      const tails = await Promise.all(scenarios.map((s) => stores.log.tail(s.id)));
      expect(tails.every((tail) => tail !== undefined)).toBe(true);
    },
    60_000,
  );

  it('seeds the cloud hardware demo fixture (#210)', async () => {
    const stores = emptyStores(0);
    const summary = await seedDemoModel(stores, { directory: HARDWARE_DIRECTORY });
    const manifest = JSON.parse(
      readFileSync(join(HARDWARE_DIRECTORY, 'manifest.json'), 'utf8'),
    ) as { counts: { intersections: Record<string, number> } };
    const intersections = Object.values(manifest.counts.intersections).reduce((a, b) => a + b, 0);
    expect(summary).toMatchObject({ seeded: true, scenarios: 2, intersections });
    expect(summary.values).toBeGreaterThan(0);

    const read = new DocumentReadService({ log: stores.log, cache: new ModelCache(stores.blobs) });
    const model = await read.getModel();
    expect(model.cubes.map((cube) => cube.code)).toEqual([
      'SERVER_DEMAND',
      'COMPONENT_DEMAND',
      'BOM',
    ]);
    const { worksheets } = await read.listWorksheets();
    expect(worksheets.map((worksheet) => worksheet.name)).toEqual(['Demand review']);
  }, 120_000);

  it('converts the seeded hardware model to attribute dimensions: one ALTOS-COMPUTING vendor value', async () => {
    const stores = emptyStores(0);
    await seedDemoModel(stores, { directory: HARDWARE_DIRECTORY, attributes: true });
    const head = await stores.log.modelHead();
    const document = await decodeAnyDocument(
      'head',
      (await stores.blobs.get(head.modelKey as string)) as Uint8Array,
    );
    if (!isAttributeDocument(document)) {
      throw new Error('the seeded model is not in the attribute format');
    }
    expect(() => validateAttributeDocument(document)).not.toThrow();
    const server = document.dimensions.find((d) => d.kind === 'standard' && d.code === 'SERVER');
    if (server?.kind !== 'standard') {
      throw new Error('no server dimension');
    }
    expect(server.mainItem.name).toBe('Server Type');
    const vendor = server.attributes.find((a) => a.code === 'VENDOR');
    expect(vendor?.values.codes.filter((code) => code === 'ALTOS-COMPUTING')).toHaveLength(1);
    const altos = vendor?.values.codes.indexOf('ALTOS-COMPUTING') as number;
    const column = server.mainItems.valueIndex[vendor?.id as string] as Int32Array;
    const altosItems = server.mainItems.names.filter(
      (name, row) => name.startsWith('Altos Computing') && column[row] === altos,
    );
    expect(altosItems.length).toBe(
      server.mainItems.names.filter((name) => name.startsWith('Altos Computing')).length,
    );
    expect(altosItems.length).toBeGreaterThan(1);
    // The seed's own import left the head at the tree version; the conversion moved it on.
    expect(head.version).toBeGreaterThan(2);
  }, 120_000);

  it('does nothing when the environment already has a model', async () => {
    const stores = emptyStores(0);
    await seedDemoModel(stores, { directory: FIXTURE_DIRECTORY });
    const head = await stores.log.modelHead();
    const again = await seedDemoModel(stores, { directory: FIXTURE_DIRECTORY });
    expect(again).toEqual({ seeded: false, scenarios: 0, intersections: 0, values: 0 });
    expect(await stores.log.modelHead()).toEqual(head);
  }, 60_000);
});

describe('seedDemoModel with replace', () => {
  async function documentOf(stores: DocumentStores): Promise<ModelDocument> {
    const head = await stores.log.modelHead();
    return (await new ModelCache(stores.blobs).get(head.version, head.modelKey as string)).document;
  }

  it('puts the fixture in as a new model version that reuses none of the old ids', async () => {
    const stores = emptyStores(0);
    await seedDemoModel(stores, { directory: FIXTURE_DIRECTORY });
    const before = await stores.log.modelHead();
    const old = await documentOf(stores);

    const summary = await seedDemoModel(stores, { directory: FIXTURE_DIRECTORY, replace: true });
    expect(summary).toMatchObject({ seeded: true, replacedModelKey: before.modelKey });
    expect(summary.values).toBeGreaterThan(0);

    const after = await stores.log.modelHead();
    expect(after.version).toBeGreaterThan(before.version);
    expect(after.modelKey).not.toBe(before.modelKey);
    // The old document is kept.
    expect(await stores.blobs.get(before.modelKey as string)).toBeDefined();

    const fresh = await documentOf(stores);
    const ids = (items: ReadonlyArray<{ id: string }>) => items.map((item) => Number(item.id));
    expect(Math.min(...ids(fresh.scenarios))).toBeGreaterThanOrEqual(old.nextId.scenario);
    expect(Math.min(...ids(fresh.cubes))).toBeGreaterThanOrEqual(old.nextId.cube);
    expect(Math.min(...ids(fresh.measures))).toBeGreaterThanOrEqual(old.nextId.measure);
    expect(Math.min(...ids(fresh.dimensions))).toBeGreaterThanOrEqual(old.nextId.dimension);
    expect(fresh.cubes.map((cube) => cube.code)).toEqual(old.cubes.map((cube) => cube.code));

    const read = new DocumentReadService({ log: stores.log, cache: new ModelCache(stores.blobs) });
    const { worksheets } = await read.listWorksheets();
    expect(worksheets.map((worksheet) => worksheet.name)).toEqual(['Demand review']);
    const tails = await Promise.all(fresh.scenarios.map((s) => stores.log.tail(s.id)));
    expect(tails.every((tail) => tail !== undefined)).toBe(true);
  }, 120_000);

  it('fails, replacing nothing, when the model changes while it runs', async () => {
    const stores = emptyStores(0);
    await seedDemoModel(stores, { directory: FIXTURE_DIRECTORY });
    const before = await stores.log.modelHead();
    const log = stores.log;
    const racing: DocumentStores = {
      ...stores,
      log: Object.assign(Object.create(Object.getPrototypeOf(log) as object) as typeof log, log, {
        switchModel: () => Promise.resolve(false),
      }),
    };
    await expect(
      seedDemoModel(racing, { directory: FIXTURE_DIRECTORY, replace: true }),
    ).rejects.toThrow(/changed from version \d+ while seeding; nothing was replaced/);
    expect(await stores.log.modelHead()).toEqual(before);
  }, 120_000);
});
