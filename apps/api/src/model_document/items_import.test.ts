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
import { createAttribute, createDimension } from './attribute_changes';
import { csvRow } from '../import/csv';
import { exportAttributeValues, importAttributeValues } from './values_import';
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

/** The server dimension with its attributes and their value lists, as #264 has an admin make them. */
function serverWithLists(lists: Record<string, readonly string[]> = SERVER_LISTS): {
  document: AttributeModelDocument;
  id: string;
} {
  const { document: empty, id } = emptyDimensionDocument();
  let document = empty;
  for (const [code, values] of Object.entries(lists)) {
    const created = createAttribute(document, id, { code, name: code });
    const attributeId = created.result.attributes.find((a) => a.code === code)!.id;
    const text = ['code,description', ...values.map((value) => csvRow([value, value]))].join('\n');
    const imported = importAttributeValues(created.document, id, attributeId, `${text}\n`);
    if (!imported.report.ok) throw new Error('the value list did not import');
    document = imported.document;
  }
  return { document, id };
}

const SERVER_LISTS: Record<string, readonly string[]> = {
  FAMILY: ['TURIN', 'GENOA', 'MILAN', 'X', 'Y'],
  VENDOR: ['ALTOS-COMPUTING', 'BETA, INC'],
  CPU: ['EPYC-9555', 'EPYC-7453'],
};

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
  it('adds main items whose value codes are all in the lists, with blanks as -', () => {
    const { document, id } = serverWithLists();
    const { document: next, report } = importMainItems(document, id, FILE);
    expect(report).toMatchObject({
      ok: true,
      type: 'items',
      stats: { itemsCreated: 3, itemsUpdated: 0, attributesCreated: 0 },
    });
    expect(() => validateAttributeDocument(next)).not.toThrow();
    const server = dimensionOf(next, id);
    expect(server.attributes.map((a) => a.code)).toEqual(['FAMILY', 'VENDOR', 'CPU']);
    expect(valueOf(server, 'TURIN-1S-64C', 'VENDOR')).toBe('ALTOS-COMPUTING');
    expect(valueOf(server, 'GENOA-2S-96C', 'VENDOR')).toBe('ALTOS-COMPUTING');
    expect(valueOf(server, 'GENOA-2S-96C', 'CPU')).toBe('-');
    expect(valueOf(server, 'MILAN-2S', 'VENDOR')).toBe('BETA, INC');
    // The lists are the ones the admin made: the file added no value.
    const vendor = server.attributes.find((a) => a.code === 'VENDOR')!;
    expect(vendor.values.codes).toEqual(['-', 'ALTOS-COMPUTING', 'BETA, INC']);
    expect(vendor.values.ids).toEqual(
      dimensionOf(document, id).attributes.find((a) => a.code === 'VENDOR')!.values.ids,
    );
  });

  it('rejects a value code that is not in the list, listing each cell, and imports nothing (#264)', () => {
    const { document, id } = serverWithLists();
    const { document: after, report } = importMainItems(
      document,
      id,
      [
        'code,name,FAMILY,VENDOR,CPU',
        'A,Alpha,TURIN,ALTOS-COMPUTING,EPYC-9555',
        'B,Beta,ZEN,NEW-VENDOR,EPYC-9555',
        'C,Gamma,GENOA,ALTOS-COMPUTING,',
        'D,Delta,MILAN,ALTOS-COMPUTING,EPYC-9999',
      ].join('\n'),
      'servers.csv',
    );
    expect(after).toBe(document);
    expect(report.ok).toBe(false);
    expect(report.totalIssues).toBe(3);
    expect(report.issues).toEqual([
      {
        file: 'servers.csv',
        row: 3,
        column: 'FAMILY',
        reason:
          'value ZEN is not in the list of attribute FAMILY: add it on its value page or import its value file first',
      },
      {
        file: 'servers.csv',
        row: 3,
        column: 'VENDOR',
        reason:
          'value NEW-VENDOR is not in the list of attribute VENDOR: add it on its value page or import its value file first',
      },
      {
        file: 'servers.csv',
        row: 5,
        column: 'CPU',
        reason:
          'value EPYC-9999 is not in the list of attribute CPU: add it on its value page or import its value file first',
      },
    ]);
  });

  it('imports the same file once the value is added to its list (#264)', () => {
    const { document, id } = serverWithLists();
    const text = 'code,name,FAMILY\nA,Alpha,ZEN';
    expect(importMainItems(document, id, text).report.ok).toBe(false);
    const family = dimensionOf(document, id).attributes.find((a) => a.code === 'FAMILY')!;
    const listed = importAttributeValues(document, id, family.id, 'code,description\nZEN,Zen\n');
    const loaded = importMainItems(listed.document, id, text);
    expect(loaded.report.ok).toBe(true);
    expect(valueOf(dimensionOf(loaded.document, id), 'A', 'FAMILY')).toBe('Zen');
  });

  it('adds an attribute for a new header, whose list has - alone, so its cells must be blank (#264)', () => {
    const { document, id } = serverWithLists();
    const blank = importMainItems(document, id, 'code,name,GPU\nA,Alpha,\nB,Beta,-');
    expect(blank.report).toMatchObject({ ok: true, stats: { attributesCreated: 1 } });
    const gpu = dimensionOf(blank.document, id).attributes.find((a) => a.code === 'GPU')!;
    expect(gpu.values.codes).toEqual(['-']);
    const named = importMainItems(document, id, 'code,name,GPU\nA,Alpha,H100');
    expect(named.document).toBe(document);
    expect(named.report.issues).toEqual([
      expect.objectContaining({ row: 2, column: 'GPU', reason: expect.stringMatching(/H100/) }),
    ]);
  });

  it('updates existing main items for the columns in the file and never deletes', () => {
    const { document, id } = serverWithLists();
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
    const { document, id } = serverWithLists();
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
    const { document, id } = serverWithLists();
    const first = importMainItems(document, id, FILE).document;
    const again = importMainItems(first, id, exportMainItems(first, id));
    expect(again.document).toBe(first);
    expect(again.report).toMatchObject({
      ok: true,
      stats: { itemsCreated: 0, itemsUpdated: 0 },
    });
  });

  it('reports every problem with its file row and changes nothing', () => {
    const { document, id } = serverWithLists();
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
    await seedDemoModel(stores, { directory });
    const head = await stores.log.modelHead();
    const seeded = await decodeAnyDocument(
      'head',
      (await stores.blobs.get(head.modelKey as string)) as Uint8Array,
    );
    if (!isAttributeDocument(seeded)) throw new Error('not converted');
    const server = seeded.dimensions.find((d) => d.kind === 'standard' && d.code === 'SERVER')!;
    const file = exportMainItems(seeded, server.id);
    // A new environment: the SERVER dimension with the attributes and value lists of the seeded one
    // but no main items, which is what the main items file needs first (#264).
    const fresh = emptyDimensionDocument();
    for (const attribute of (server as StandardAttributeDimension).attributes) {
      const created = createAttribute(fresh.document, fresh.id, {
        code: attribute.code,
        name: attribute.name,
      });
      const target = created.result.attributes.find((a) => a.code === attribute.code)!;
      const listed = importAttributeValues(
        created.document,
        fresh.id,
        target.id,
        exportAttributeValues(seeded, server.id, attribute.id),
      );
      expect(listed.report.ok).toBe(true);
      fresh.document = listed.document;
    }
    const loaded = importMainItems(fresh.document, fresh.id, file, 'server_items.csv');
    expect(loaded.report.ok).toBe(true);
    const reloaded = dimensionOf(loaded.document, fresh.id);
    const original = server as StandardAttributeDimension;
    expect(reloaded.mainItems.codes).toEqual(original.mainItems.codes);
    expect(reloaded.mainItems.names).toEqual(original.mainItems.names);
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
    const product = harness.document.dimensions.find(
      (d) => d.kind === 'standard' && d.code === 'PRODUCT',
    ) as StandardAttributeDimension;
    const listed = product.attributes
      .find((a) => a.code === 'CATEGORY')!
      .values.codes.find((code) => code !== '-')!;
    const unknown = await importItemsFile(
      harness.service,
      'ada',
      'PRODUCT',
      textSource('unknown.csv', 'code,name,CATEGORY\nP-NEW,New product,NOT-A-CATEGORY'),
    );
    expect(unknown).toMatchObject({
      ok: false,
      issues: [{ file: 'unknown.csv', row: 2, column: 'CATEGORY' }],
    });
    expect((await harness.log.modelHead()).version).toBe(1);
    const source = textSource('products.csv', `code,name,CATEGORY\nP-NEW,New product,${listed}`);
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
