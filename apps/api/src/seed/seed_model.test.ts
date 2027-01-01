import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MemoryReasonStore } from '../cells/reason_store';
import type { DocumentStores } from '../document_app';
import { MemoryAuditStore, MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { FIXTURE_DIRECTORY } from '../import_pipeline/test_support';
import { MemoryImportJobStore } from '../import_pipeline/memory_job_store';
import {
  decodeAnyDocument,
  isAttributeDocument,
  type AttributeModelDocument,
  type StandardAttributeDimension,
} from '../model_document/attribute_document';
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

/** The head model document, which the seed writes in the attribute format. */
async function headDocument(stores: DocumentStores): Promise<AttributeModelDocument> {
  const head = await stores.log.modelHead();
  const document = await decodeAnyDocument(
    'head',
    (await stores.blobs.get(head.modelKey as string)) as Uint8Array,
  );
  if (!isAttributeDocument(document)) {
    throw new Error('the seeded model is not in the attribute format');
  }
  return document;
}

function standard(document: AttributeModelDocument, code: string): StandardAttributeDimension {
  const dimension = document.dimensions.find((d) => d.kind === 'standard' && d.code === code);
  if (dimension?.kind !== 'standard') {
    throw new Error(`no dimension ${code}`);
  }
  return dimension;
}

describe('seedDemoModel', () => {
  it.each([0, 1])(
    'writes the attribute model, the bases and a worksheet into an empty environment (initial version %i)',
    async (initial) => {
      const stores = emptyStores(initial);
      const summary = await seedDemoModel(stores, { directory: FIXTURE_DIRECTORY });
      expect(summary.seeded).toBe(true);
      expect(summary.scenarios).toBeGreaterThan(0);
      expect(summary.intersections).toBeGreaterThan(0);
      expect(summary.values).toBeGreaterThan(0);

      const document = await headDocument(stores);
      expect(() => validateAttributeDocument(document)).not.toThrow();
      expect(document.modelVersion).toBeGreaterThan(initial);
      expect(document.cubes.length).toBeGreaterThan(0);
      // Each dimension's main items come from its main items file, with the attributes of
      // attributes.csv in that order.
      const product = standard(document, 'PRODUCT');
      expect(product.mainItem.name).toBe('Product');
      expect(product.attributes.map((a) => a.name)).toEqual([
        'Category',
        'Family',
        'Type',
        'segment',
        'rank',
        'active',
      ]);
      expect(product.mainItems.codes.slice(0, 2)).toEqual(['SKU-001', 'SKU-002']);
      const category = product.attributes[0];
      expect(category?.values.codes.slice(0, 2)).toEqual(['-', 'CATEGORY-01']);
      // The value list of an attribute from a level is described by the level member's name.
      expect(category?.values.descriptions.slice(0, 3)).toEqual([
        '-',
        'Category 01',
        'Category 02',
      ]);
      expect(document.cubes.every((cube) => cube.intersections.ids.length > 0)).toBe(true);
      expect(document.legacyScopes).toEqual([]);

      // One worksheet over the first cube: the grouping attributes of each dimension, then its
      // main item.
      expect(document.worksheets.map((worksheet) => worksheet.name)).toEqual(['Demand review']);
      const [worksheet] = document.worksheets;
      const location = standard(document, 'LOCATION');
      expect(worksheet?.rows).toEqual([
        ...['CATEGORY', 'FAMILY', 'TYPE'].map((code) => ({
          dimensionId: product.id,
          attributeId: product.attributes.find((a) => a.code === code)?.id,
        })),
        { dimensionId: product.id, attributeId: product.mainItem.attributeId },
        ...['REGION', 'COUNTRY'].map((code) => ({
          dimensionId: location.id,
          attributeId: location.attributes.find((a) => a.code === code)?.id,
        })),
        { dimensionId: location.id, attributeId: location.mainItem.attributeId },
      ]);
      expect(worksheet?.measureIds).toHaveLength(4);
      // Every scenario's log starts from its genesis and has moved on with the imports.
      const tails = await Promise.all(document.scenarios.map((s) => stores.log.tail(s.id)));
      expect(tails.every((tail) => tail !== undefined)).toBe(true);
    },
    60_000,
  );

  it('seeds the cloud hardware demo fixture (#210) with one ALTOS-COMPUTING vendor value and no conversion', async () => {
    const stores = emptyStores(0);
    const summary = await seedDemoModel(stores, { directory: HARDWARE_DIRECTORY });
    const manifest = JSON.parse(
      readFileSync(join(HARDWARE_DIRECTORY, 'manifest.json'), 'utf8'),
    ) as { counts: { intersections: Record<string, number> } };
    const intersections = Object.values(manifest.counts.intersections).reduce((a, b) => a + b, 0);
    expect(summary).toMatchObject({ seeded: true, scenarios: 2, intersections });
    expect(summary.values).toBeGreaterThan(0);

    const document = await headDocument(stores);
    expect(() => validateAttributeDocument(document)).not.toThrow();
    expect(document.cubes.map((cube) => cube.code)).toEqual([
      'SERVER_DEMAND',
      'COMPONENT_DEMAND',
      'BOM',
    ]);
    expect(document.worksheets.map((worksheet) => worksheet.name)).toEqual(['Demand review']);
    expect(document.legacyScopes).toEqual([]);

    const server = standard(document, 'SERVER');
    expect(server.mainItem.name).toBe('Server Type');
    expect(server.attributes.slice(0, 2).map((a) => a.code)).toEqual(['FAMILY', 'VENDOR']);
    const vendor = server.attributes.find((a) => a.code === 'VENDOR');
    expect(vendor?.values.codes.filter((code) => code === 'ALTOS-COMPUTING')).toHaveLength(1);
    expect(vendor?.values.descriptions[vendor.values.codes.indexOf('ALTOS-COMPUTING')]).toBe(
      'Altos Computing',
    );
    const altos = vendor?.values.codes.indexOf('ALTOS-COMPUTING') as number;
    const column = server.mainItems.valueIndex[vendor?.id as string] as Int32Array;
    const altosItems = server.mainItems.names.filter(
      (name, row) => name.startsWith('Altos Computing') && column[row] === altos,
    );
    expect(altosItems.length).toBe(
      server.mainItems.names.filter((name) => name.startsWith('Altos Computing')).length,
    );
    expect(altosItems.length).toBeGreaterThan(1);
    // Altos Computing makes server types in more than one family, and is still one value.
    const family = server.attributes.find((a) => a.code === 'FAMILY');
    const familyColumn = server.mainItems.valueIndex[family?.id as string] as Int32Array;
    const familiesOfAltos = new Set(
      server.mainItems.ids.flatMap((_, row) => (column[row] === altos ? [familyColumn[row]] : [])),
    );
    expect(familiesOfAltos.size).toBeGreaterThan(1);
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
  it('puts the fixture in as a new model version that reuses none of the old ids', async () => {
    const stores = emptyStores(0);
    await seedDemoModel(stores, { directory: FIXTURE_DIRECTORY });
    const before = await stores.log.modelHead();
    const old = await headDocument(stores);

    const summary = await seedDemoModel(stores, { directory: FIXTURE_DIRECTORY, replace: true });
    expect(summary).toMatchObject({ seeded: true, replacedModelKey: before.modelKey });
    expect(summary.values).toBeGreaterThan(0);

    const after = await stores.log.modelHead();
    expect(after.version).toBeGreaterThan(before.version);
    expect(after.modelKey).not.toBe(before.modelKey);
    // The old document is kept.
    expect(await stores.blobs.get(before.modelKey as string)).toBeDefined();

    const fresh = await headDocument(stores);
    expect(() => validateAttributeDocument(fresh)).not.toThrow();
    const ids = (items: ReadonlyArray<{ id: string }>) => items.map((item) => Number(item.id));
    expect(Math.min(...ids(fresh.scenarios))).toBeGreaterThanOrEqual(old.nextId.scenario);
    expect(Math.min(...ids(fresh.cubes))).toBeGreaterThanOrEqual(old.nextId.cube);
    expect(Math.min(...ids(fresh.measures))).toBeGreaterThanOrEqual(old.nextId.measure);
    expect(Math.min(...ids(fresh.dimensions))).toBeGreaterThanOrEqual(old.nextId.dimension);
    const attributes = (document: AttributeModelDocument) =>
      document.dimensions.flatMap((d) => (d.kind === 'standard' ? d.attributes : []));
    expect(Math.min(...ids(attributes(fresh)))).toBeGreaterThanOrEqual(old.nextId.attribute);
    const itemIds = (document: AttributeModelDocument) =>
      document.dimensions.flatMap((d) => (d.kind === 'standard' ? d.mainItems.ids : []));
    expect(Math.min(...itemIds(fresh).map(Number))).toBeGreaterThanOrEqual(old.nextId.member);
    expect(fresh.cubes.map((cube) => cube.code)).toEqual(old.cubes.map((cube) => cube.code));
    expect(fresh.worksheets.map((worksheet) => worksheet.name)).toEqual(['Demand review']);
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
