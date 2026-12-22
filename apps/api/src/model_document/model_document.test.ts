import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MemoryBlobStore } from '../event_log/memory_stores';
import { UnsupportedFormatError } from '../event_log/stored_format';
import {
  allocateIds,
  decodeDocument,
  encodeDocument,
  ID_KINDS,
  memberAttributes,
  modelDocumentKey,
  numericId,
  type ModelDocument,
} from './document';
import {
  ModelCache,
  ModelDocumentMissingError,
  indexModel,
  isLeaf,
  loadModel,
} from './loaded_model';
import { buildDemoDocument, clone } from './test_support';
import { validateDocument } from './validate_document';
import { transitionNeedsCounts, validateTransition } from './validate_transition';
import { ValueCounts } from '../event_log/value_counts';

const here = fileURLToPath(new URL('.', import.meta.url));
const GOLDEN = join(here, '__fixtures__', 'format_1', 'model_document.json.gz');

/** The small model the golden file holds. */
const goldenSource = (): ModelDocument =>
  buildDemoDocument({ products: 3, locations: 2, years: 1 });

describe('the stored format', () => {
  it('round-trips the demo model exactly, through gzip and JSON', async () => {
    const document = buildDemoDocument();
    const stored = await encodeDocument(document);
    expect(await decodeDocument('model document', stored)).toEqual(document);
  });

  it('writes gzip-compressed JSON that starts with the format number', async () => {
    const stored = await encodeDocument(buildDemoDocument({ products: 2, locations: 2, years: 1 }));
    const text = gunzipSync(stored).toString('utf8');
    expect(text.startsWith('{"format":1,')).toBe(true);
  });

  it('refuses a document whose format this release cannot read', async () => {
    const stored = await encodeDocument(
      buildDemoDocument({ products: 2, locations: 2, years: 1 }),
      9,
    );
    await expect(decodeDocument('model document m1', stored)).rejects.toBeInstanceOf(
      UnsupportedFormatError,
    );
  });

  it('matches the golden file of format 1 (regenerate with UPDATE_GOLDEN=1 only for a new format)', async () => {
    if (process.env['UPDATE_GOLDEN'] === '1') {
      mkdirSync(join(here, '__fixtures__', 'format_1'), { recursive: true });
      writeFileSync(GOLDEN, await encodeDocument(goldenSource()));
    }
    const stored = new Uint8Array(readFileSync(GOLDEN));
    const decoded = await decodeDocument('golden model document', stored);
    expect(decoded).toEqual(goldenSource());
    expect(() => validateDocument(decoded)).not.toThrow();
  });

  it('stores intersections as one member-id column per dimension', () => {
    const cube = buildDemoDocument().cubes[0]!;
    expect(cube.intersections.members).toHaveLength(cube.dimensionIds.length);
    for (const column of cube.intersections.members) {
      expect(column).toHaveLength(cube.intersections.ids.length);
    }
  });

  it('keeps today’s ids as they are, and names the key by write id', () => {
    expect(modelDocumentKey('w123')).toBe('models/w123.json.gz');
    expect(numericId('42')).toBe(42);
    expect(numericId('0')).toBeUndefined();
    expect(numericId('4a')).toBeUndefined();
    expect(numericId('')).toBeUndefined();
  });

  it('reads attributes back as the API shows them: a null column entry is absent', () => {
    const { members } = buildDemoDocument().dimensions[0]!;
    expect(memberAttributes(members, 0)).toBeUndefined();
    expect(memberAttributes(members, 1)).toEqual({ group: 'even' });
  });
});

describe('loading', () => {
  it('fetches by key, gunzips, parses and builds the member and intersection indexes', async () => {
    const document = buildDemoDocument();
    const blobs = new MemoryBlobStore();
    await blobs.putIfAbsent(modelDocumentKey('a'), await encodeDocument(document));
    const model = await loadModel(blobs, modelDocumentKey('a'));
    expect(model.document).toEqual(document);
    expect(model.memberById.size).toBe(
      document.dimensions.reduce((n, d) => n + d.members.ids.length, 0),
    );
    expect(model.cubeById.get(document.cubes[0]!.id)).toBe(0);
    expect(model.measureById.size).toBe(3);

    const product = model.dimensions[0]!;
    expect(product.rowByCode.get('ALL')).toBe(0);
    expect(product.rootRow).toBe(0);
    // The root has the categories as children; the last product is a leaf; leaves are derived.
    expect(isLeaf(model, 0, 0)).toBe(false);
    expect(isLeaf(model, 0, document.dimensions[0]!.members.ids.length - 1)).toBe(true);
    // Intersections resolve by member tuple.
    const cube = document.cubes[0]!;
    const tuple = cube.intersections.members.map((column) => column[5] as string);
    expect(model.intersectionRowByKey[0]?.get(tuple.join('|'))).toBe(5);
    expect(model.intersectionCube.get(cube.intersections.ids[5] as string)).toBe(0);
  });

  it('fails clearly when the named document is missing', async () => {
    await expect(loadModel(new MemoryBlobStore(), 'models/none.json.gz')).rejects.toBeInstanceOf(
      ModelDocumentMissingError,
    );
  });

  it('caches by model version: one fetch however many callers, even concurrent ones', async () => {
    const blobs = new MemoryBlobStore();
    await blobs.putIfAbsent('models/a.json.gz', await encodeDocument(buildDemoDocument()));
    let fetches = 0;
    const counting = {
      get: (key: string) => {
        fetches += 1;
        return blobs.get(key);
      },
      putIfAbsent: blobs.putIfAbsent.bind(blobs),
    };
    const cache = new ModelCache(counting);
    const [first, second] = await Promise.all([
      cache.get(1, 'models/a.json.gz'),
      cache.get(1, 'models/a.json.gz'),
    ]);
    expect(first).toBe(second);
    expect(await cache.get(1, 'models/a.json.gz')).toBe(first);
    expect(fetches).toBe(1);
  });

  it('does not keep a failed load, and refuses a document of another version', async () => {
    const blobs = new MemoryBlobStore();
    const cache = new ModelCache(blobs);
    await expect(cache.get(1, 'models/late.json.gz')).rejects.toBeInstanceOf(
      ModelDocumentMissingError,
    );
    await blobs.putIfAbsent('models/late.json.gz', await encodeDocument(buildDemoDocument()));
    await expect(cache.get(1, 'models/late.json.gz')).resolves.toBeDefined();
    await expect(cache.get(2, 'models/late.json.gz')).rejects.toThrow(/is version 1, not 2/);
  });

  it('keeps the newest versions and a model it was handed', async () => {
    const blobs = new MemoryBlobStore();
    const cache = new ModelCache(blobs, 2);
    const doc = buildDemoDocument({ products: 2, locations: 2, years: 1 });
    for (const version of [1, 2, 3]) {
      cache.put(indexModel({ ...clone(doc), modelVersion: version }));
    }
    // Version 1 was evicted and is not in the store; 2 and 3 are served from memory.
    await expect(cache.get(1, 'models/x.json.gz')).rejects.toBeInstanceOf(
      ModelDocumentMissingError,
    );
    await expect(cache.get(3, 'models/x.json.gz')).resolves.toMatchObject({
      document: { modelVersion: 3 },
    });
    expect(() => new ModelCache(blobs, 0)).toThrow(RangeError);
  });
});

describe('id allocation', () => {
  it('allocates from the counter of its kind and never reuses an id', () => {
    const document = buildDemoDocument();
    const { ids, document: moved } = allocateIds(document, 'member', 3);
    expect(ids).toEqual([0, 1, 2].map((i) => String(document.nextId.member + i)));
    expect(moved.nextId.member).toBe(document.nextId.member + 3);
    expect(moved.nextId.cube).toBe(document.nextId.cube);
    expect(document.nextId.member).toBe(moved.nextId.member - 3); // the input is untouched
    const again = allocateIds(moved, 'member', 1);
    expect(ids).not.toContain(again.ids[0]);
  });

  it('rejects a negative or fractional count, and allows none', () => {
    const document = buildDemoDocument();
    expect(() => allocateIds(document, 'cube', -1)).toThrow(RangeError);
    expect(() => allocateIds(document, 'cube', 1.5)).toThrow(RangeError);
    expect(allocateIds(document, 'cube', 0).ids).toEqual([]);
  });
});

/** Valid changes, as the model service will make them: each returns the next document. */
type Change = (document: ModelDocument, pick: number) => ModelDocument;

const CHANGES: Record<string, Change> = {
  renameMeasure: (d, pick) => {
    const next = clone(d);
    const measure = next.measures[pick % next.measures.length]!;
    measure.name = `${measure.name}!`;
    return next;
  },
  addScenario: (d) => {
    const { ids, document } = allocateIds(clone(d), 'scenario', 1);
    document.scenarios.push({
      id: ids[0] as string,
      code: `S${ids[0] as string}`,
      name: `Scenario ${ids[0] as string}`,
      isDefault: false,
      status: 'active',
    });
    return document;
  },
  addWorksheet: (d) => {
    const { ids, document } = allocateIds(clone(d), 'worksheet', 1);
    document.worksheets.push({
      ...document.worksheets[0]!,
      id: ids[0] as string,
      name: `Sheet ${ids[0] as string}`,
    });
    return document;
  },
  addLeafProduct: (d, pick) => {
    // A new product under an existing family, with one intersection per location.
    const { ids, document } = allocateIds(clone(d), 'member', 1);
    const product = document.dimensions[0]!;
    const m = product.members;
    const families = m.levelIds
      .map((level, row) => (level === product.levels[1]!.id ? row : -1))
      .filter((row) => row >= 0);
    const familyRow = families[pick % families.length] as number;
    m.ids.push(ids[0] as string);
    m.codes.push(`NEW-${ids[0] as string}`);
    m.names.push('New product');
    m.parentIds.push(m.ids[familyRow] as string);
    m.levelIds.push(product.levels[2]!.id);
    m.sortOrders.push(999);
    for (const column of Object.values(m.attributes)) column.push(null);
    const cube = document.cubes[0]!;
    const locations = new Set(cube.intersections.members[1]);
    const withIds = allocateIds(document, 'intersection', locations.size);
    [...locations].forEach((locationId, i) => {
      cube.intersections.ids.push(withIds.ids[i] as string);
      cube.intersections.members[0]!.push(ids[0] as string);
      cube.intersections.members[1]!.push(locationId);
    });
    return withIds.document;
  },
  dropLastProduct: (d) => {
    // Remove the most recently added leaf product and its intersections; only when it has no children.
    const next = clone(d);
    const m = next.dimensions[0]!.members;
    const row = m.ids.length - 1;
    const id = m.ids[row] as string;
    if (next.dimensions[0]!.levels[2]!.id !== m.levelIds[row]) return next;
    for (const key of ['ids', 'codes', 'names', 'parentIds', 'levelIds', 'sortOrders'] as const)
      m[key].pop();
    for (const column of Object.values(m.attributes)) column.pop();
    const cube = next.cubes[0]!;
    const keep = cube.intersections.members[0]!.map((member) => member !== id);
    cube.intersections.ids = cube.intersections.ids.filter((_, i) => keep[i]);
    cube.intersections.members = cube.intersections.members.map((column) =>
      column.filter((_, i) => keep[i]),
    );
    return next;
  },
  growHorizon: (d) => {
    const next = clone(d);
    next.time.horizonEndYear += 1;
    return next;
  },
};

describe('property: a valid document stays valid under valid changes', () => {
  it('passes validateDocument and validateTransition after every change, and ids only move forward', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.constantFrom(...Object.keys(CHANGES)), fc.nat(1000)), {
          minLength: 1,
          maxLength: 12,
        }),
        (steps) => {
          let current = buildDemoDocument({ products: 12, locations: 3, years: 1 });
          let model = validateDocument(clone(current));
          const issued = new Map<string, Set<string>>(ID_KINDS.map((kind) => [kind, new Set()]));
          for (const [name, pick] of steps) {
            const change = CHANGES[name] as Change;
            const after = change(current, pick);
            after.modelVersion = current.modelVersion + 1;
            const afterModel = validateDocument(after);
            validateTransition(model, afterModel, ValueCounts.from([]));
            for (const kind of ID_KINDS) {
              expect(after.nextId[kind]).toBeGreaterThanOrEqual(current.nextId[kind]);
              issued.get(kind)!.add(String(after.nextId[kind]));
            }
            expect(transitionNeedsCounts(model, afterModel)).toBe(
              name === 'dropLastProduct' &&
                afterModel.intersectionCube.size < model.intersectionCube.size,
            );
            current = after;
            model = afterModel;
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});
