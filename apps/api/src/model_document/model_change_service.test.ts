import { describe, expect, it } from 'vitest';
import { MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { cellCountSource } from '../event_log/test_support';
import { ModelError } from '../model/errors';
import { modelDocumentKey, type ModelDocument } from './document';
import { ModelCache } from './loaded_model';
import { ModelChangeService } from './model_change_service';
import {
  buildDemoDocument,
  changeHarness as harness,
  dimensionByCode,
  levelIdByName,
  memberIdByCode,
  type ChangeHarness as Harness,
} from './test_support';

const ACTOR = 'ada@example.test';

/** The error a call rejects with, as the routes would answer it. */
async function failure(call: Promise<unknown>): Promise<ModelError> {
  const error = await call.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ModelError);
  return error as ModelError;
}

/** The head, the scenario logs and the blobs are as they were before the rejected change. */
async function expectUntouched(h: Harness, blobsBefore: readonly string[]): Promise<void> {
  expect(await h.log.modelHead()).toEqual({ version: 1, modelKey: modelDocumentKey('v1') });
  expect(h.blobs.keys().sort()).toEqual([...blobsBefore].sort());
  const tail = await h.log.tail(h.scenarioId);
  expect(tail?.epoch).toBe(1);
  expect(tail?.kind === 'genesis' || tail?.kind === 'thaw').toBe(true);
}

function intersectionsOf(document: ModelDocument, memberId: string): string[] {
  const { ids, members } = document.cubes[0]!.intersections;
  return ids.filter((_, row) => members.some((column) => column[row] === memberId));
}

describe('the model change of a mutation (design §5.3)', () => {
  it('writes document N+1, moves the head with the change record and thaws every scenario', async () => {
    const h = await harness();
    const created = await h.service.createDimension(ACTOR, {
      code: 'CHANNEL',
      name: 'Channel',
      levels: ['Group', 'Channel'],
    });
    expect(created.modelVersion).toBe(2);
    expect(created.data).toMatchObject({
      code: 'CHANNEL',
      kind: 'standard',
      levels: [
        { name: 'Group', depth: 0 },
        { name: 'Channel', depth: 1 },
      ],
    });
    const head = await h.log.modelHead();
    expect(head).toEqual({
      version: 2,
      modelKey: modelDocumentKey('w1'),
      change: {
        user: ACTOR,
        entity: 'dimension',
        entityId: created.data.id,
        action: 'create',
        summary: { code: 'CHANNEL', name: 'Channel', levels: ['Group', 'Channel'] },
      },
    });
    expect(h.blobs.has(modelDocumentKey('w1'))).toBe(true);
    expect(h.log.history(h.scenarioId).map((entry) => [entry.kind, entry.epoch])).toEqual([
      ['genesis', 1],
      ['freeze', 1],
      ['thaw', 2],
    ]);
    const current = await h.service.current();
    expect(current.document.modelVersion).toBe(2);
    const channel = dimensionByCode(current.document, 'CHANNEL');
    expect(channel.members.codes).toEqual(['ALL']);
    expect(channel.members.parentIds).toEqual([null]);
  });

  it('answers a change that changes nothing without touching the model', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const result = await h.service.updateDimension(ACTOR, product.id, { name: product.name });
    expect(result).toMatchObject({ modelVersion: 1, data: { id: product.id } });
    expect(h.log.history(h.scenarioId)).toHaveLength(1);
  });

  it('leaves the head, the scenarios and the blobs unchanged when a validator rejects the change', async () => {
    const h = await harness();
    const blobsBefore = h.blobs.keys();
    const error = await failure(
      h.service.createDimension(ACTOR, { code: 'PRODUCT', name: 'Again', levels: ['L'] }),
    );
    expect(error.statusCode).toBe(409);
    expect(error.code).toBe('duplicate');
    await expectUntouched(h, blobsBefore);
  });

  it('answers 409 model_changing while another model change holds a scenario', async () => {
    const h = await harness();
    await h.log.append({
      scenarioId: h.scenarioId,
      version: 2,
      commitId: 'other-change',
      attempt: 1,
      epoch: 1,
      kind: 'freeze',
      at: Date.now(),
      freezeUntil: Date.now() + 60_000,
    });
    const product = dimensionByCode(h.document, 'PRODUCT');
    const error = await failure(h.service.updateDimension(ACTOR, product.id, { name: 'Goods' }));
    expect(error.statusCode).toBe(409);
    expect(error.code).toBe('model_changing');
    expect((await h.log.modelHead()).version).toBe(1);
  });

  it('computes the change again on the model that won the head', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const location = dimensionByCode(h.document, 'LOCATION');
    const [first, second] = await Promise.all([
      h.service.updateDimension(ACTOR, product.id, { name: 'Goods' }),
      h.service.updateDimension(ACTOR, location.id, { name: 'Places' }),
    ]);
    expect(new Set([first.modelVersion, second.modelVersion])).toEqual(new Set([2, 3]));
    const current = await h.service.current();
    expect(dimensionByCode(current.document, 'PRODUCT').name).toBe('Goods');
    expect(dimensionByCode(current.document, 'LOCATION').name).toBe('Places');
  });

  it('reads an environment with no document as the empty model', async () => {
    const blobs = new MemoryBlobStore();
    const service = new ModelChangeService({
      log: new MemoryLogStore(),
      blobs,
      cache: new ModelCache(blobs),
      countSource: cellCountSource,
    });
    const { document } = await service.current();
    expect(document).toMatchObject({
      modelVersion: 1,
      cubes: [],
      measures: [],
      worksheets: [],
      scenarios: [],
    });
    expect(document.dimensions.map((d) => d.kind)).toEqual(['time']);
  });

  it('writes the first document on the first change to an empty environment', async () => {
    const log = new MemoryLogStore();
    const blobs = new MemoryBlobStore();
    const service = new ModelChangeService({
      log,
      blobs,
      cache: new ModelCache(blobs),
      countSource: cellCountSource,
      retryDelayMs: 1,
    });
    const created = await service.createDimension(ACTOR, {
      code: 'PRODUCT',
      name: 'Product',
      levels: ['Family', 'Product'],
    });
    expect(created).toMatchObject({ modelVersion: 2, data: { code: 'PRODUCT' } });
    const head = await log.modelHead();
    expect(head.version).toBe(2);
    expect(head.modelKey).toBeDefined();
    const current = await service.current();
    expect(current.document.modelVersion).toBe(2);
    expect(current.document.dimensions.map((d) => d.code)).toEqual(['TIME', 'PRODUCT']);
  });

  it('configures time on an empty environment, whatever the horizon', async () => {
    const blobs = new MemoryBlobStore();
    const service = new ModelChangeService({
      log: new MemoryLogStore(),
      blobs,
      cache: new ModelCache(blobs),
      countSource: cellCountSource,
      retryDelayMs: 1,
    });
    const result = await service.updateTimeConfiguration(ACTOR, {
      type: 'gregorian_iso',
      weekStartDay: 1,
      horizonStartYear: 2027,
      horizonEndYear: 2028,
    });
    expect(result.data.addedMembers).toBeGreaterThan(0);
  });
});

describe('dimensions', () => {
  it('renames a dimension and records the fields that changed', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const result = await h.service.updateDimension(ACTOR, product.id, { name: 'Goods' });
    expect(result).toMatchObject({ modelVersion: 2, data: { name: 'Goods', code: 'PRODUCT' } });
    expect((await h.log.modelHead()).change).toEqual({
      user: ACTOR,
      entity: 'dimension',
      entityId: product.id,
      action: 'update',
      summary: { changes: { name: { from: 'Product', to: 'Goods' } } },
    });
  });

  it('answers 404 for a dimension that does not exist and 422 for the time dimension', async () => {
    const h = await harness();
    const missing = await failure(h.service.updateDimension(ACTOR, '9999', { name: 'X' }));
    expect(missing.statusCode).toBe(404);
    const time = dimensionByCode(h.document, 'TIME');
    const generated = await failure(h.service.updateDimension(ACTOR, time.id, { name: 'X' }));
    expect(generated.statusCode).toBe(422);
  });

  it('blocks deleting a dimension a cube or a worksheet uses, and deletes an unused one', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const blobsBefore = h.blobs.keys();
    const blocked = await failure(h.service.deleteDimension(ACTOR, product.id));
    expect(blocked.statusCode).toBe(409);
    expect(blocked.code).toBe('model_constraint');
    expect(blocked.message).toBe('Dimension PRODUCT is still in use');
    const blocking = (blocked.details as { blocking: { kind: string }[] }).blocking;
    expect(blocking.map((b) => b.kind).sort()).toEqual(['cube', 'worksheet']);
    await expectUntouched(h, blobsBefore);

    const created = await h.service.createDimension(ACTOR, {
      code: 'TEMP',
      name: 'Temp',
      levels: ['L'],
    });
    const deleted = await h.service.deleteDimension(ACTOR, created.data.id);
    expect(deleted).toEqual({ data: null, modelVersion: 3 });
    const current = await h.service.current();
    expect(current.document.dimensions.some((d) => d.code === 'TEMP')).toBe(false);
  });
});

describe('levels', () => {
  it('adds a level below the leaf level, renames it and deletes it', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const added = await h.service.addLevel(ACTOR, product.id, { name: 'Variant' });
    expect(added.data.levels.map((l) => [l.name, l.depth])).toEqual([
      ['Category', 0],
      ['Family', 1],
      ['Product', 2],
      ['Variant', 3],
    ]);
    const variant = added.data.levels[3]!.id;
    const renamed = await h.service.renameLevel(ACTOR, product.id, variant, 'SKU');
    expect(renamed.data.levels[3]).toMatchObject({ id: variant, name: 'SKU' });
    const deleted = await h.service.deleteLevel(ACTOR, product.id, variant);
    expect(deleted.data.levels.map((l) => l.name)).toEqual(['Category', 'Family', 'Product']);
    expect(deleted.modelVersion).toBe(4);
  });

  it('blocks a level above levels that hold members, and deleting a level with members', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const above = await failure(h.service.addLevel(ACTOR, product.id, { name: 'Top', depth: 0 }));
    expect(above.statusCode).toBe(409);
    const family = levelIdByName(h.document, 'PRODUCT', 'Family');
    const inUse = await failure(h.service.deleteLevel(ACTOR, product.id, family));
    expect(inUse.statusCode).toBe(409);
    expect(inUse.message).toBe('Level Family is still in use');
  });

  it('refuses to delete the last level', async () => {
    const h = await harness();
    const created = await h.service.createDimension(ACTOR, {
      code: 'ONE',
      name: 'One',
      levels: ['Only'],
    });
    const only = created.data.levels[0]!.id;
    const error = await failure(h.service.deleteLevel(ACTOR, created.data.id, only));
    expect(error.statusCode).toBe(422);
    expect(error.message).toBe('A dimension needs at least one level');
  });

  it('reorders levels without members as one change of their depths', async () => {
    const h = await harness();
    const created = await h.service.createDimension(ACTOR, {
      code: 'CHANNEL',
      name: 'Channel',
      levels: ['Group', 'Channel', 'Outlet'],
    });
    const [group, channel, outlet] = created.data.levels.map((l) => l.id) as [
      string,
      string,
      string,
    ];
    const reordered = await h.service.reorderLevels(ACTOR, created.data.id, {
      levelIds: [outlet, group, channel],
    });
    expect(reordered.modelVersion).toBe(3);
    expect(reordered.data.levels.map((l) => [l.id, l.depth])).toEqual([
      [outlet, 0],
      [group, 1],
      [channel, 2],
    ]);
    expect((await h.log.modelHead()).change).toMatchObject({
      entity: 'dimension',
      entityId: created.data.id,
      action: 'update',
    });
    const again = await h.service.reorderLevels(ACTOR, created.data.id, {
      levelIds: [outlet, group, channel],
    });
    expect(again.modelVersion).toBe(3);
  });

  it('blocks reordering levels that hold members with the blocking data of today', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const [category, family, leaf] = ['Category', 'Family', 'Product'].map((name) =>
      levelIdByName(h.document, 'PRODUCT', name),
    ) as [string, string, string];
    const blobsBefore = h.blobs.keys();
    const error = await failure(
      h.service.reorderLevels(ACTOR, product.id, { levelIds: [family, category, leaf] }),
    );
    expect(error.statusCode).toBe(409);
    expect(error.code).toBe('model_constraint');
    expect(error.message).toBe('Levels that hold members cannot change their depth');
    expect((error.details as { blocking: unknown[] }).blocking).toEqual([
      {
        kind: 'members',
        id: family,
        code: 'Family',
        count: 2,
        description: 'level Family has 2 members',
      },
      {
        kind: 'members',
        id: category,
        code: 'Category',
        count: 1,
        description: 'level Category has 1 members',
      },
    ]);
    await expectUntouched(h, blobsBefore);
  });

  it('refuses a level list that omits, repeats or invents a level, and the time dimension', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const levels = product.levels.map((l) => l.id);
    for (const levelIds of [levels.slice(1), [...levels.slice(0, 2), '9999']]) {
      const error = await failure(h.service.reorderLevels(ACTOR, product.id, { levelIds }));
      expect(error.statusCode).toBe(422);
      expect(error.message).toBe('levelIds must list every level of the dimension exactly once');
    }
    const time = dimensionByCode(h.document, 'TIME');
    const generated = await failure(
      h.service.reorderLevels(ACTOR, time.id, { levelIds: time.levels.map((l) => l.id) }),
    );
    expect(generated.statusCode).toBe(422);
  });
});

describe('members', () => {
  it('creates a member under the root on the top level, after its siblings', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const created = await h.service.createMember(ACTOR, product.id, {
      code: 'NEW-CAT',
      name: 'New category',
      attributes: { group: 'odd' },
    });
    expect(created.modelVersion).toBe(2);
    expect(created.data).toMatchObject({
      code: 'NEW-CAT',
      parentId: memberIdByCode(h.document, 'PRODUCT', 'ALL'),
      levelId: levelIdByName(h.document, 'PRODUCT', 'Category'),
      sortOrder: 1,
      isLeaf: true,
      attributes: { group: 'odd' },
    });
    expect((await h.log.modelHead()).change).toEqual({
      user: ACTOR,
      entity: 'member',
      entityId: created.data.id,
      action: 'create',
      summary: {
        dimensionId: product.id,
        code: 'NEW-CAT',
        name: 'New category',
        parentId: created.data.parentId,
      },
    });
  });

  it('refuses a child of a leaf on the deepest level and of a member with intersections', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const leaf = memberIdByCode(h.document, 'PRODUCT', 'PRODUCT-2-0');
    const deepest = await failure(
      h.service.createMember(ACTOR, product.id, { code: 'X', name: 'X', parentId: leaf }),
    );
    expect(deepest.statusCode).toBe(422);
    expect(deepest.message).toBe(
      'Member PRODUCT-2-0 is at the deepest level: add a level below it first',
    );

    await h.service.addLevel(ACTOR, product.id, { name: 'Variant' });
    const used = await failure(
      h.service.createMember(ACTOR, product.id, { code: 'X', name: 'X', parentId: leaf }),
    );
    expect(used.statusCode).toBe(409);
    expect(used.message).toBe(
      'Member PRODUCT-2-0 is used by intersections and cannot get children',
    );
    expect((used.details as { blocking: unknown[] }).blocking).toEqual([
      {
        kind: 'intersections',
        id: leaf,
        code: 'PRODUCT-2-0',
        count: 4,
        description: 'member PRODUCT-2-0 is part of 4 intersections',
      },
    ]);
  });

  it('refuses members of the time dimension', async () => {
    const h = await harness();
    const time = dimensionByCode(h.document, 'TIME');
    const error = await failure(h.service.createMember(ACTOR, time.id, { code: 'X', name: 'X' }));
    expect(error.statusCode).toBe(422);
    expect(error.message).toBe(
      'Time members are generated from the time configuration and cannot be edited here',
    );
  });

  it('renames, clears the attributes of and moves a member to a parent on the same level', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const family0 = memberIdByCode(h.document, 'PRODUCT', 'PRODUCT-1-0');
    const family1 = memberIdByCode(h.document, 'PRODUCT', 'PRODUCT-1-1');
    const item = memberIdByCode(h.document, 'PRODUCT', 'PRODUCT-2-0');
    const updated = await h.service.updateMember(ACTOR, product.id, item, {
      name: 'Renamed',
      parentId: family1,
      attributes: null,
    });
    expect(updated.data).toMatchObject({ id: item, name: 'Renamed', parentId: family1 });
    expect(updated.data.attributes).toBeUndefined();
    expect((await h.log.modelHead()).change).toEqual({
      user: ACTOR,
      entity: 'member',
      entityId: item,
      action: 'update',
      summary: {
        dimensionId: product.id,
        changes: {
          name: { from: 'Product 0', to: 'Renamed' },
          parentId: { from: family0, to: family1 },
          attributes: { from: { group: 'even' }, to: null },
        },
      },
    });
  });

  it('keeps a member on its level and refuses to change the root', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const item = memberIdByCode(h.document, 'PRODUCT', 'PRODUCT-2-0');
    const category = memberIdByCode(h.document, 'PRODUCT', 'PRODUCT-0-0');
    const moved = await failure(
      h.service.updateMember(ACTOR, product.id, item, { parentId: category }),
    );
    expect(moved.statusCode).toBe(422);
    expect(moved.message).toBe(
      'Member PRODUCT-2-0 must stay on its level: choose a parent on the same level as PRODUCT-1-0',
    );
    const root = memberIdByCode(h.document, 'PRODUCT', 'ALL');
    const rootChange = await failure(
      h.service.updateMember(ACTOR, product.id, root, { name: 'X' }),
    );
    expect(rootChange.statusCode).toBe(422);
    expect(rootChange.message).toBe('The root member "All" cannot be changed');
  });

  it('reorders the children of a parent and refuses an incomplete list', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const category = memberIdByCode(h.document, 'PRODUCT', 'PRODUCT-0-0');
    const family0 = memberIdByCode(h.document, 'PRODUCT', 'PRODUCT-1-0');
    const family1 = memberIdByCode(h.document, 'PRODUCT', 'PRODUCT-1-1');
    const reordered = await h.service.reorderMembers(ACTOR, product.id, {
      parentId: category,
      memberIds: [family1, family0],
    });
    expect(reordered).toEqual({ data: { memberIds: [family1, family0] }, modelVersion: 2 });
    const current = await h.service.current();
    const { members } = dimensionByCode(current.document, 'PRODUCT');
    expect(members.sortOrders[members.ids.indexOf(family1)]).toBe(1);
    expect(members.sortOrders[members.ids.indexOf(family0)]).toBe(2);
    expect((await h.log.modelHead()).change).toEqual({
      user: ACTOR,
      entity: 'member',
      entityId: category,
      action: 'update',
      summary: { dimensionId: product.id, reordered: 2, parentId: category },
    });

    const same = await h.service.reorderMembers(ACTOR, product.id, {
      parentId: category,
      memberIds: [family1, family0],
    });
    expect(same.modelVersion).toBe(2);

    const error = await failure(
      h.service.reorderMembers(ACTOR, product.id, { parentId: category, memberIds: [family1] }),
    );
    expect(error.statusCode).toBe(422);
    expect(error.message).toBe('memberIds must list every child of PRODUCT-0-0 exactly once');
    expect(error.details).toEqual({ missing: [family0], unknown: [] });
  });

  it('deletes a leaf without values with its intersections', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const item = memberIdByCode(h.document, 'PRODUCT', 'PRODUCT-2-11');
    const deleted = await h.service.deleteMember(ACTOR, product.id, item);
    expect(deleted).toEqual({
      data: { deletedMembers: 1, deletedIntersections: 4 },
      modelVersion: 2,
    });
    const current = await h.service.current();
    expect(current.document.cubes[0]!.intersections.ids).toHaveLength(44);
    expect(current.memberById.has(item)).toBe(false);
    expect((await h.log.modelHead()).change).toEqual({
      user: ACTOR,
      entity: 'member',
      entityId: item,
      action: 'delete',
      summary: {
        dimensionId: product.id,
        code: 'PRODUCT-2-11',
        name: 'Product 11',
        deletedMembers: 1,
        deletedIntersections: 4,
      },
    });
  });

  it('blocks deleting a member with children unless cascade is set', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const family1 = memberIdByCode(h.document, 'PRODUCT', 'PRODUCT-1-1');
    const error = await failure(h.service.deleteMember(ACTOR, product.id, family1));
    expect(error.statusCode).toBe(409);
    expect(error.message).toBe('Member PRODUCT-1-1 has children');
    expect((error.details as { blocking: unknown[] }).blocking).toEqual([
      {
        kind: 'children',
        id: family1,
        code: 'PRODUCT-1-1',
        count: 2,
        description: 'member PRODUCT-1-1 has 2 descendants; delete them too with cascade=true',
      },
    ]);
    const cascaded = await h.service.deleteMember(ACTOR, product.id, family1, true);
    expect(cascaded.data).toEqual({ deletedMembers: 3, deletedIntersections: 8 });
  });

  it('blocks deleting a member whose subtree has values, per measure', async () => {
    const units = buildDemoDocument().measures[0]!.id;
    const forecast = buildDemoDocument().measures[1]!.id;
    const document = buildDemoDocument();
    const family1 = memberIdByCode(document, 'PRODUCT', 'PRODUCT-1-1');
    const item = memberIdByCode(document, 'PRODUCT', 'PRODUCT-2-10');
    const [first, second] = intersectionsOf(document, item) as [string, string];
    const h = await harness(
      [
        [units, first, 1200],
        [units, second, 300],
        [forecast, first, 5],
      ],
      document,
    );
    const product = dimensionByCode(h.document, 'PRODUCT');
    const blobsBefore = h.blobs.keys();
    const error = await failure(h.service.deleteMember(ACTOR, product.id, family1, true));
    expect(error.statusCode).toBe(409);
    expect(error.code).toBe('model_constraint');
    expect(error.message).toBe('Member PRODUCT-1-1 has values');
    expect((error.details as { blocking: unknown[] }).blocking).toEqual([
      {
        kind: 'measure_values',
        id: units,
        code: 'UNITS',
        count: 1500,
        description: 'measure UNITS has 1,500 values under PRODUCT-1-1',
      },
      {
        kind: 'measure_values',
        id: forecast,
        code: 'FORECAST',
        count: 5,
        description: 'measure FORECAST has 5 values under PRODUCT-1-1',
      },
    ]);
    await expectUntouched(h, blobsBefore);

    const sibling = memberIdByCode(document, 'PRODUCT', 'PRODUCT-2-0');
    const free = await h.service.deleteMember(ACTOR, product.id, sibling);
    expect(free.data).toEqual({ deletedMembers: 1, deletedIntersections: 4 });
  });

  it('refuses to delete the root and answers 404 for an unknown member', async () => {
    const h = await harness();
    const product = dimensionByCode(h.document, 'PRODUCT');
    const root = memberIdByCode(h.document, 'PRODUCT', 'ALL');
    const error = await failure(h.service.deleteMember(ACTOR, product.id, root, true));
    expect(error.statusCode).toBe(422);
    const missing = await failure(h.service.deleteMember(ACTOR, product.id, '99999'));
    expect(missing.statusCode).toBe(404);
  });
});
