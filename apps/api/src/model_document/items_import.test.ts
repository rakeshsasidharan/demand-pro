import { describe, expect, it } from 'vitest';
import { MemoryAuditStore, MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { MemoryReasonStore } from '../cells/reason_store';
import { MemoryImportJobStore } from '../import_pipeline/memory_job_store';
import type { DocumentStores } from '../document_app';
import { seedDemoModel } from '../seed/seed_model';
import { fileURLToPath } from 'node:url';
import {
  decodeAnyDocument,
  isAttributeDocument,
  type AttributeModelDocument,
  type StandardAttributeDimension,
} from './attribute_document';
import { createDimension } from './attribute_changes';
import { textSource } from '../import/source';
import { attributeHarness } from './attribute_test_support';
import { importItemsFile } from './items_importer';
import { exportMainItems, importMainItems } from './items_import';
import { validateAttributeDocument } from './validate_attribute_document';
import { convertToAttributes } from './convert_attributes';
import { buildDemoDocument } from './test_support';

function emptyDimensionDocument(): { document: AttributeModelDocument; id: string } {
  const base = convertToAttributes(buildDemoDocument({ products: 1, locations: 1 })).document;
  const created = createDimension(base, {
    code: 'SERVER',
    name: 'Server',
    mainItemName: 'Server Type',
  });
  return { document: created.document, id: created.result.id };
}

const dimensionOf = (document: AttributeModelDocument, id: string): StandardAttributeDimension =>
  document.dimensions.find((d) => d.id === id) as StandardAttributeDimension;

/** The description of an item's value for an attribute code. */
function valueOf(dimension: StandardAttributeDimension, item: string, attribute: string): string {
  const row = dimension.mainItems.codes.indexOf(item);
  const column = dimension.attributes.find((a) => a.code === attribute)!;
  return column.values.descriptions[
    (dimension.mainItems.valueIndex[column.id] as Int32Array)[row]!
  ]!;
}

const FILE = [
  'code,name,FAMILY,VENDOR,CPU',
  'TURIN-1S-64C,Turin 1S 64-core,TURIN,ALTOS-COMPUTING,EPYC-9555',
  'GENOA-2S-96C,Genoa 2S 96-core,GENOA,ALTOS-COMPUTING,',
  'MILAN-2S,Milan 2S,MILAN,"BETA, INC",EPYC-7453',
].join('\n');

describe('importMainItems', () => {
  it('adds main items, and the attributes and values the file names, with blanks as -', () => {
    const { document, id } = emptyDimensionDocument();
    const { document: next, report } = importMainItems(document, id, FILE);
    expect(report).toMatchObject({
      ok: true,
      type: 'items',
      stats: { itemsCreated: 3, itemsUpdated: 0, attributesCreated: 3, valuesCreated: 7 },
    });
    expect(() => validateAttributeDocument(next)).not.toThrow();
    const server = dimensionOf(next, id);
    expect(server.attributes.map((a) => [a.code, a.name])).toEqual([
      ['FAMILY', 'FAMILY'],
      ['VENDOR', 'VENDOR'],
      ['CPU', 'CPU'],
    ]);
    expect(valueOf(server, 'TURIN-1S-64C', 'VENDOR')).toBe('ALTOS-COMPUTING');
    expect(valueOf(server, 'GENOA-2S-96C', 'VENDOR')).toBe('ALTOS-COMPUTING');
    expect(valueOf(server, 'GENOA-2S-96C', 'CPU')).toBe('-');
    expect(valueOf(server, 'MILAN-2S', 'VENDOR')).toBe('BETA, INC');
    // One Altos value shared by both servers, whose description is the code.
    const vendor = server.attributes.find((a) => a.code === 'VENDOR')!;
    expect(vendor.values.codes.filter((c) => c === 'ALTOS-COMPUTING')).toHaveLength(1);
    expect(vendor.values.codes).toContain('-');
  });

  it('updates existing main items for the columns in the file and never deletes', () => {
    const { document, id } = emptyDimensionDocument();
    const first = importMainItems(document, id, FILE).document;
    const second = importMainItems(
      first,
      id,
      [
        'code,name,VENDOR',
        'TURIN-1S-64C,Turin renamed,BETA, INC'.replace('BETA, INC', '"BETA, INC"'),
      ].join('\n'),
    );
    expect(second.report.stats).toMatchObject({
      itemsCreated: 0,
      itemsUpdated: 1,
      attributesCreated: 0,
    });
    const server = dimensionOf(second.document, id);
    expect(server.mainItems.names[0]).toBe('Turin renamed');
    // Moved to the new Vendor; the columns left out of the file keep what they had.
    expect(valueOf(server, 'TURIN-1S-64C', 'VENDOR')).toBe('BETA, INC');
    expect(valueOf(server, 'TURIN-1S-64C', 'FAMILY')).toBe('TURIN');
    expect(server.mainItems.codes).toHaveLength(3);
    expect(server.mainItems.ids).toEqual(dimensionOf(first, id).mainItems.ids);
  });

  it("moves a main item's cells to the new vendor's totals", () => {
    const { document, id } = emptyDimensionDocument();
    const first = importMainItems(document, id, FILE).document;
    const totals = (doc: AttributeModelDocument): Record<string, number> => {
      const server = dimensionOf(doc, id);
      const units: Record<string, number> = {
        'TURIN-1S-64C': 100,
        'GENOA-2S-96C': 50,
        'MILAN-2S': 7,
      };
      const vendor = server.attributes.find((a) => a.code === 'VENDOR')!;
      const result: Record<string, number> = {};
      server.mainItems.codes.forEach((code, row) => {
        const name =
          vendor.values.descriptions[(server.mainItems.valueIndex[vendor.id] as Int32Array)[row]!]!;
        result[name] = (result[name] ?? 0) + units[code]!;
      });
      return result;
    };
    expect(totals(first)).toEqual({ 'ALTOS-COMPUTING': 150, 'BETA, INC': 7 });
    const moved = importMainItems(
      first,
      id,
      'code,name,VENDOR\nTURIN-1S-64C,Turin 1S 64-core,"BETA, INC"',
    ).document;
    expect(totals(moved)).toEqual({ 'ALTOS-COMPUTING': 50, 'BETA, INC': 107 });
  });

  it('changes nothing when the file changes nothing', () => {
    const { document, id } = emptyDimensionDocument();
    const first = importMainItems(document, id, FILE).document;
    const again = importMainItems(first, id, exportMainItems(first, id));
    expect(again.document).toBe(first);
    expect(again.report).toMatchObject({
      ok: true,
      stats: { itemsCreated: 0, itemsUpdated: 0, valuesCreated: 0 },
    });
  });

  it('reports every problem with its file row and changes nothing', () => {
    const { document, id } = emptyDimensionDocument();
    const text = [
      'code,name,FAMILY',
      'A,Alpha,X',
      ',No code,X',
      'B,,X',
      'A,Duplicate,X',
      'C,Too,many,columns',
      'D,"Unterminated,X',
      'E,Fine,Y',
    ].join('\n');
    const { document: after, report } = importMainItems(document, id, text, 'servers.csv');
    expect(after).toBe(document);
    expect(report.ok).toBe(false);
    expect(report.issues.map((issue) => [issue.row, issue.file])).toEqual([
      [3, 'servers.csv'],
      [4, 'servers.csv'],
      [5, 'servers.csv'],
      [6, 'servers.csv'],
      [7, 'servers.csv'],
    ]);
    expect(report.issues[2]!.reason).toMatch(/duplicate code A/);
    expect(report.stats).toMatchObject({ rows: 7 });
  });

  it('rejects bad headers', () => {
    const { document, id } = emptyDimensionDocument();
    const bad = (text: string) =>
      importMainItems(document, id, text).report.issues.map((i) => i.reason);
    expect(bad('')).toEqual([expect.stringMatching(/empty/)]);
    expect(bad('name,code\nA,B')).toEqual([expect.stringMatching(/start with `code,name`/)]);
    expect(bad('code,name,FAMILY,FAMILY\n')[0]).toMatch(/appears twice/);
    expect(bad('code,name,@main\n')[0]).toMatch(/cannot be an attribute column/);
    expect(bad('code,name,\n')[0]).toMatch(/no header/);
    expect(bad('code,name,"x\n')[0]).toMatch(/not valid CSV/);
  });

  it('refuses a file that would give a dimension more than 50 attributes', () => {
    const { document, id } = emptyDimensionDocument();
    const header = ['code', 'name', ...Array.from({ length: 51 }, (_, n) => `A${String(n)}`)].join(
      ',',
    );
    const { report } = importMainItems(document, id, `${header}\n`);
    expect(report.ok).toBe(false);
    expect(report.issues[0]!.reason).toMatch(/more than 50 attributes/);
  });

  it('caps the issues it lists but counts them all', () => {
    const { document, id } = emptyDimensionDocument();
    const rows = Array.from({ length: 30 }, () => ',x,y');
    const { report } = importMainItems(
      document,
      id,
      ['code,name,FAMILY', ...rows].join('\n'),
      'f.csv',
      10,
    );
    expect(report.issues).toHaveLength(10);
    expect(report.totalIssues).toBe(30);
    expect(report.truncated).toBe(true);
  });

  it('refuses the time dimension and unknown dimensions', () => {
    const { document } = emptyDimensionDocument();
    const time = document.dimensions.find((d) => d.kind === 'time')!;
    expect(() => importMainItems(document, time.id, 'code,name\n')).toThrow(/time dimension/);
    expect(() => importMainItems(document, 'nope', 'code,name\n')).toThrow(/does not exist/);
  });

  it('loads the hardware demo from a main items file per dimension', async () => {
    const directory = fileURLToPath(
      new URL('../../../../tools/datagen/fixtures/hardware/', import.meta.url),
    );
    const stores: DocumentStores = {
      log: new MemoryLogStore({ initialModelVersion: 0 }),
      blobs: new MemoryBlobStore(),
      audit: new MemoryAuditStore(),
      reasons: new MemoryReasonStore(),
      jobs: new MemoryImportJobStore(),
    };
    await seedDemoModel(stores, { directory, attributes: true });
    const head = await stores.log.modelHead();
    const seeded = await decodeAnyDocument(
      'head',
      (await stores.blobs.get(head.modelKey as string)) as Uint8Array,
    );
    if (!isAttributeDocument(seeded)) throw new Error('not converted');
    const server = seeded.dimensions.find((d) => d.kind === 'standard' && d.code === 'SERVER')!;
    const file = exportMainItems(seeded, server.id);
    // A new environment: the same model with the SERVER dimension emptied of items and attributes.
    const fresh = emptyDimensionDocument();
    const loaded = importMainItems(fresh.document, fresh.id, file, 'server_items.csv');
    expect(loaded.report.ok).toBe(true);
    const reloaded = dimensionOf(loaded.document, fresh.id);
    const original = server as StandardAttributeDimension;
    expect(reloaded.mainItems.codes).toEqual(original.mainItems.codes);
    expect(reloaded.mainItems.names).toEqual(original.mainItems.names);
    // The file carries value codes, so descriptions of new values are their codes.
    const codeOf = (
      dimension: StandardAttributeDimension,
      row: number,
      attributeCode: string,
    ): string => {
      const attribute = dimension.attributes.find((a) => a.code === attributeCode)!;
      return attribute.values.codes[
        (dimension.mainItems.valueIndex[attribute.id] as Int32Array)[row]!
      ]!;
    };
    expect(reloaded.attributes.map((a) => a.code)).toEqual(original.attributes.map((a) => a.code));
    for (const attribute of original.attributes) {
      original.mainItems.codes.forEach((_, row) => {
        expect(codeOf(reloaded, row, attribute.code)).toBe(codeOf(original, row, attribute.code));
      });
    }
    const vendor = reloaded.attributes.find((a) => a.code === 'VENDOR')!;
    expect(vendor.values.codes.filter((c) => c === 'ALTOS-COMPUTING')).toHaveLength(1);
    expect(() => validateAttributeDocument(loaded.document)).not.toThrow();
  }, 120_000);
});

describe('importItemsFile', () => {
  it('imports a file into the dimension named by its code, through the fenced model change', async () => {
    const harness = await attributeHarness();
    const source = textSource('products.csv', 'code,name,CATEGORY\nP-NEW,New product,Cat 1');
    const report = await importItemsFile(harness.service, 'ada', 'PRODUCT', source);
    expect(report).toMatchObject({ ok: true, stats: { itemsCreated: 1, attributesCreated: 0 } });
    expect((await harness.log.modelHead()).version).toBe(2);
    await expect(importItemsFile(harness.service, 'ada', 'NOPE', source)).rejects.toThrow(
      /does not exist/,
    );
    const bad = await importItemsFile(
      harness.service,
      'ada',
      'PRODUCT',
      textSource('bad.csv', 'name,code\n'),
    );
    expect(bad.ok).toBe(false);
    expect((await harness.log.modelHead()).version).toBe(2);
  });
});
