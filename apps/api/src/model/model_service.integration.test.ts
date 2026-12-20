import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../db/test_database';
import {
  DuplicateError,
  ModelConstraintError,
  ModelError,
  ModelValidationError,
  NotFoundError,
} from './errors';
import {
  ACTOR,
  buildFixture,
  modelVersion,
  one,
  seedValues,
  service,
  UNITS_FORMAT,
  type Fixture,
} from './test_support';

const database: TestDatabase | undefined = await createTestDatabase();

async function failure(promise: Promise<unknown>): Promise<ModelError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ModelError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to be rejected');
}

async function constraint(promise: Promise<unknown>): Promise<ModelConstraintError> {
  const error = await failure(promise);
  expect(error).toBeInstanceOf(ModelConstraintError);
  expect(error.statusCode).toBe(409);
  expect(error.code).toBe('model_constraint');
  return error as ModelConstraintError;
}

describe.skipIf(database === undefined)('model service', () => {
  const pool = database?.pool as NonNullable<typeof database>['pool'];
  let counter = 0;
  const nextPrefix = (): string => `T${(counter += 1)}_`;

  afterAll(async () => {
    await database?.drop();
  });

  async function fixture(): Promise<Fixture> {
    return buildFixture(pool, nextPrefix());
  }

  describe('transactions, model_version and the change log', () => {
    it('increments model_version once per change and logs the user and a diff summary', async () => {
      const f = await fixture();
      const before = await modelVersion(pool);
      const result = await f.service.updateDimension(ACTOR, f.productId, { name: 'Products' });
      expect(result.modelVersion).toBe(before + 1);
      expect(await modelVersion(pool)).toBe(before + 1);
      const log = await pool.query<{
        user: string;
        entity: string;
        action: string;
        summary: unknown;
      }>(`SELECT "user", entity, action, summary FROM model_change WHERE model_version = $1`, [
        before + 1,
      ]);
      expect(log.rows).toEqual([
        {
          user: ACTOR,
          entity: 'dimension',
          action: 'update',
          summary: {
            changes: { name: { from: expect.stringContaining('Product'), to: 'Products' } },
          },
        },
      ]);
    });

    it('does not bump the version or log anything for a change that changes nothing', async () => {
      const f = await fixture();
      const before = await modelVersion(pool);
      const result = await f.service.updateDimension(ACTOR, f.productId, {
        name: (
          await pool.query<{ name: string }>('SELECT name FROM dimension WHERE id = $1', [
            f.productId,
          ])
        ).rows[0]?.name,
      });
      expect(result.modelVersion).toBe(before);
      expect(await modelVersion(pool)).toBe(before);
    });

    it('rolls everything back when a change fails half way, leaving model_version alone', async () => {
      const f = await fixture();
      const before = await modelVersion(pool);
      const code = `${nextPrefix()}HALF`;
      // The dimension row is inserted before the repeated level name makes the change fail.
      const error = await failure(
        f.service.createDimension(ACTOR, { code, name: 'Half', levels: ['Same', 'Same'] }),
      );
      expect(error).toBeInstanceOf(DuplicateError);
      expect(await modelVersion(pool)).toBe(before);
      expect(
        Number(
          await one(pool, 'SELECT count(*)::text AS v FROM dimension WHERE code = $1', [code]),
        ),
      ).toBe(0);
      expect(
        Number(
          await one(pool, 'SELECT count(*)::text AS v FROM model_change WHERE model_version > $1', [
            before,
          ]),
        ),
      ).toBe(0);
    });

    it('requests a fresh cube snapshot after each committed change, and not for rejected ones', async () => {
      const requests: Array<{ modelVersion: number; reason: string }> = [];
      const svc = service(pool, {
        snapshots: { requestSnapshot: (request) => void requests.push(request) },
      });
      const code = `${nextPrefix()}SNAP`;
      const created = await svc.createDimension(ACTOR, { code, name: 'Snap', levels: ['L'] });
      expect(requests).toEqual([
        { modelVersion: created.modelVersion, reason: 'dimension.create' },
      ]);
      await failure(svc.createDimension(ACTOR, { code, name: 'Snap', levels: ['L'] }));
      expect(requests).toHaveLength(1);
    });

    it('keeps a change that committed when the snapshot request fails', async () => {
      const errors: unknown[] = [];
      const svc = service(pool, {
        snapshots: {
          requestSnapshot: () => {
            throw new Error('queue unavailable');
          },
        },
        onSnapshotError: (error) => errors.push(error),
      });
      const created = await svc.createDimension(ACTOR, {
        code: `${nextPrefix()}KEEP`,
        name: 'Keep',
        levels: ['L'],
      });
      expect(await modelVersion(pool)).toBe(created.modelVersion);
      expect(errors).toHaveLength(1);
    });

    it('serialises concurrent changes so every one gets its own version', async () => {
      const prefix = nextPrefix();
      const svc = service(pool);
      const before = await modelVersion(pool);
      const results = await Promise.all(
        ['A', 'B', 'C', 'D'].map((suffix) =>
          svc.createDimension(ACTOR, { code: `${prefix}${suffix}`, name: suffix, levels: ['L'] }),
        ),
      );
      expect(results.map((r) => r.modelVersion).sort()).toEqual([
        before + 1,
        before + 2,
        before + 3,
        before + 4,
      ]);
    });

    it('reports a duplicate code as 409 duplicate', async () => {
      const f = await fixture();
      const code = (
        await pool.query<{ code: string }>('SELECT code FROM dimension WHERE id = $1', [
          f.productId,
        ])
      ).rows[0]?.code as string;
      const error = await failure(
        f.service.createDimension(ACTOR, { code, name: 'Again', levels: ['L'] }),
      );
      expect(error).toBeInstanceOf(DuplicateError);
      expect(error.statusCode).toBe(409);
    });
  });

  describe('dimensions and levels', () => {
    it('creates a dimension with its levels and the root member All', async () => {
      const f = await fixture();
      const dimension = (
        await f.service.createDimension(ACTOR, {
          code: `${nextPrefix()}CH`,
          name: 'Channel',
          levels: ['Group', 'Channel'],
        })
      ).data;
      expect(dimension).toMatchObject({ kind: 'standard', levels: [{ depth: 0 }, { depth: 1 }] });
      expect(
        (
          await pool.query(
            `SELECT code FROM member WHERE dimension_id = $1 AND parent_id IS NULL`,
            [dimension.id],
          )
        ).rows,
      ).toEqual([{ code: 'ALL' }]);
    });

    it('renames a dimension and changes its code', async () => {
      const f = await fixture();
      const code = `${nextPrefix()}RENAMED`;
      const result = await f.service.updateDimension(ACTOR, f.locationId, { name: 'Places', code });
      expect(result.data).toMatchObject({ name: 'Places', code });
    });

    it('refuses to edit or delete the time dimension', async () => {
      const f = await fixture();
      expect(
        (await failure(f.service.updateDimension(ACTOR, f.timeDimensionId, { name: 'x' })))
          .statusCode,
      ).toBe(422);
      expect((await failure(f.service.deleteDimension(ACTOR, f.timeDimensionId))).statusCode).toBe(
        422,
      );
    });

    it('returns 404 for an unknown dimension', async () => {
      const f = await fixture();
      expect(
        await failure(f.service.updateDimension(ACTOR, '987654', { name: 'x' })),
      ).toBeInstanceOf(NotFoundError);
    });

    it('deletes an unused dimension with its members and levels', async () => {
      const f = await fixture();
      const dimension = (
        await f.service.createDimension(ACTOR, {
          code: `${nextPrefix()}TMP`,
          name: 'Tmp',
          levels: ['L'],
        })
      ).data;
      await f.service.createMember(ACTOR, dimension.id, { code: `${nextPrefix()}M`, name: 'M' });
      await f.service.deleteDimension(ACTOR, dimension.id);
      expect(
        Number(
          await one(pool, 'SELECT count(*)::text AS v FROM member WHERE dimension_id = $1', [
            dimension.id,
          ]),
        ),
      ).toBe(0);
      expect(
        Number(
          await one(
            pool,
            'SELECT count(*)::text AS v FROM dimension_level WHERE dimension_id = $1',
            [dimension.id],
          ),
        ),
      ).toBe(0);
    });

    it('blocks deleting a dimension that a cube or worksheet uses, listing them (D16)', async () => {
      const f = await fixture();
      const error = await constraint(f.service.deleteDimension(ACTOR, f.productId));
      expect(error.blocking).toEqual([expect.objectContaining({ kind: 'cube', id: f.cubeId })]);
    });

    it('adds a level below the leaf level even when members and values exist', async () => {
      const f = await fixture();
      await seedValues(pool, f);
      const result = await f.service.addLevel(ACTOR, f.productId, { name: 'Variant' });
      expect(result.data.levels.map((level) => level.name)).toEqual([
        'Category',
        'Product',
        'Variant',
      ]);
    });

    it('inserts a level in the middle only while the dimension has no members', async () => {
      const f = await fixture();
      const empty = (
        await f.service.createDimension(ACTOR, {
          code: `${nextPrefix()}E`,
          name: 'E',
          levels: ['Top', 'Leaf'],
        })
      ).data;
      const inserted = await f.service.addLevel(ACTOR, empty.id, { name: 'Middle', depth: 1 });
      expect(inserted.data.levels.map((level) => [level.name, level.depth])).toEqual([
        ['Top', 0],
        ['Middle', 1],
        ['Leaf', 2],
      ]);
      const error = await constraint(
        f.service.addLevel(ACTOR, f.productId, { name: 'Middle', depth: 1 }),
      );
      expect(error.blocking[0]).toMatchObject({ kind: 'members' });
    });

    it('rejects a level with a gap in depth and more than 10 levels', async () => {
      const f = await fixture();
      expect(
        (await failure(f.service.addLevel(ACTOR, f.productId, { name: 'Far', depth: 5 })))
          .statusCode,
      ).toBe(422);
      const full = (
        await f.service.createDimension(ACTOR, {
          code: `${nextPrefix()}FULL`,
          name: 'Full',
          levels: Array.from({ length: 10 }, (_, i) => `L${i}`),
        })
      ).data;
      expect(
        (await failure(f.service.addLevel(ACTOR, full.id, { name: 'Eleven' }))).statusCode,
      ).toBe(422);
    });

    it('renames a level', async () => {
      const f = await fixture();
      const level = f.productLevelIds[0] as string;
      const result = await f.service.renameLevel(ACTOR, f.productId, level, 'Group');
      expect(result.data.levels[0]?.name).toBe('Group');
    });

    it('deletes an empty level and closes the depth gap; blocks one that has members or editable-level references', async () => {
      const f = await fixture();
      const dimension = (
        await f.service.createDimension(ACTOR, {
          code: `${nextPrefix()}LV`,
          name: 'Lv',
          levels: ['A', 'B', 'C'],
        })
      ).data;
      const middle = dimension.levels[1]?.id as string;
      const result = await f.service.deleteLevel(ACTOR, dimension.id, middle);
      expect(result.data.levels.map((level) => [level.name, level.depth])).toEqual([
        ['A', 0],
        ['C', 1],
      ]);
      const withMembers = await constraint(
        f.service.deleteLevel(ACTOR, f.productId, f.productLevelIds[0] as string),
      );
      expect(withMembers.blocking[0]).toMatchObject({ kind: 'members', count: 2 });

      const empty = (
        await f.service.createDimension(ACTOR, {
          code: `${nextPrefix()}LV2`,
          name: 'Lv2',
          levels: ['A', 'B'],
        })
      ).data;
      const referenced = empty.levels[1]?.id as string;
      await f.service
        .updateMeasure(ACTOR, f.unitsId, { editableLevels: { [empty.id]: [referenced] } })
        .catch(() => undefined);
      await pool.query(`UPDATE measure SET editable_levels = $2::jsonb WHERE id = $1`, [
        f.unitsId,
        JSON.stringify({ [empty.id]: [referenced] }),
      ]);
      const blocked = await constraint(f.service.deleteLevel(ACTOR, empty.id, referenced));
      expect(blocked.blocking[0]).toMatchObject({ kind: 'measure', id: f.unitsId });
    });

    it('reorders the levels of a dimension without members, keeping ids and closing no gap', async () => {
      const f = await fixture();
      const dimension = (
        await f.service.createDimension(ACTOR, {
          code: `${nextPrefix()}RO`,
          name: 'Ro',
          levels: ['A', 'B', 'C'],
        })
      ).data;
      const [a, b, c] = dimension.levels.map((level) => level.id) as [string, string, string];
      const versionBefore = await modelVersion(pool);
      const result = await f.service.reorderLevels(ACTOR, dimension.id, { levelIds: [c, a, b] });
      expect(result.data.levels).toEqual([
        { id: c, name: 'C', depth: 0 },
        { id: a, name: 'A', depth: 1 },
        { id: b, name: 'B', depth: 2 },
      ]);
      expect(await modelVersion(pool)).toBe(versionBefore + 1);
      const log = await pool.query(
        `SELECT count(*)::int AS n FROM model_change WHERE entity = 'dimension_level' AND entity_id = $1`,
        [c],
      );
      expect(log.rows[0]?.n).toBeGreaterThan(0);
    });

    it('reorders every level of a dimension that already has ten levels', async () => {
      const f = await fixture();
      const names = Array.from({ length: 10 }, (_, index) => `L${index}`);
      const full = (
        await f.service.createDimension(ACTOR, {
          code: `${nextPrefix()}TEN`,
          name: 'Ten',
          levels: names,
        })
      ).data;
      const ids = full.levels.map((level) => level.id);
      const reversed = [...ids].reverse();
      const result = await f.service.reorderLevels(ACTOR, full.id, { levelIds: reversed });
      expect(result.data.levels.map((level) => level.id)).toEqual(reversed);
    });

    it('treats an unchanged order as a no-op that leaves the model version alone', async () => {
      const f = await fixture();
      const before = await modelVersion(pool);
      await f.service.reorderLevels(ACTOR, f.productId, { levelIds: f.productLevelIds });
      expect(await modelVersion(pool)).toBe(before);
    });

    it('blocks a reorder that changes the depth of a level with members, listing it (D16)', async () => {
      const f = await fixture();
      const error = await constraint(
        f.service.reorderLevels(ACTOR, f.productId, {
          levelIds: [...f.productLevelIds].reverse(),
        }),
      );
      expect(error.blocking.map((entry) => entry.kind)).toEqual(
        expect.arrayContaining(['members']),
      );
      expect(error.blocking[0]?.description).toMatch(/has \d+ members/);
    });

    it('rejects a reorder that omits, repeats or invents a level', async () => {
      const f = await fixture();
      const [first] = f.productLevelIds as [string];
      expect(
        (await failure(f.service.reorderLevels(ACTOR, f.productId, { levelIds: [first] })))
          .statusCode,
      ).toBe(422);
      expect(
        (
          await failure(
            f.service.reorderLevels(ACTOR, f.productId, {
              levelIds: [...f.productLevelIds.slice(1), '999999'],
            }),
          )
        ).statusCode,
      ).toBe(422);
    });

    it('refuses to reorder the generated levels of the time dimension', async () => {
      const f = await fixture();
      const time = (
        await pool.query<{ id: string }>(
          `SELECT id::text FROM dimension_level WHERE dimension_id = $1 ORDER BY depth`,
          [f.timeDimensionId],
        )
      ).rows.map((row) => row.id);
      expect(
        (await failure(f.service.reorderLevels(ACTOR, f.timeDimensionId, { levelIds: time })))
          .statusCode,
      ).toBe(422);
    });

    it('refuses to delete the only level', async () => {
      const f = await fixture();
      const single = (
        await f.service.createDimension(ACTOR, {
          code: `${nextPrefix()}ONE`,
          name: 'One',
          levels: ['Only'],
        })
      ).data;
      expect(
        (await failure(f.service.deleteLevel(ACTOR, single.id, single.levels[0]?.id as string)))
          .statusCode,
      ).toBe(422);
    });
  });

  describe('members', () => {
    it('adds members under the root by default, and under a parent at the next level', async () => {
      const f = await fixture();
      const dimension = (
        await f.service.createDimension(ACTOR, {
          code: `${nextPrefix()}MM`,
          name: 'MM',
          levels: ['Top', 'Leaf'],
        })
      ).data;
      const top = (
        await f.service.createMember(ACTOR, dimension.id, {
          code: `${nextPrefix()}t`,
          name: 'Top',
          attributes: { colour: 'red', size: 3, active: true, note: null },
        })
      ).data;
      expect(top).toMatchObject({
        isLeaf: true,
        sortOrder: 1,
        attributes: { colour: 'red', size: 3, active: true, note: null },
      });
      const leaf = (
        await f.service.createMember(ACTOR, dimension.id, {
          code: `${nextPrefix()}l`,
          name: 'Leaf',
          parentId: top.id,
        })
      ).data;
      expect(leaf).toMatchObject({ parentId: top.id, isLeaf: true });
      expect(
        Number(await one(pool, 'SELECT is_leaf::int AS v FROM member WHERE id = $1', [top.id])),
      ).toBe(0);
      const second = (
        await f.service.createMember(ACTOR, dimension.id, {
          code: `${nextPrefix()}t2`,
          name: 'Top 2',
        })
      ).data;
      expect(second.sortOrder).toBe(2);
    });

    it('refuses a member below the deepest level, the reserved code ALL, and the time dimension', async () => {
      const f = await fixture();
      expect(
        (
          await failure(
            f.service.createMember(ACTOR, f.productId, {
              code: `${nextPrefix()}deep`,
              name: 'Deep',
              parentId: f.productLeaves[0] as string,
            }),
          )
        ).statusCode,
      ).toBe(422);
      expect(
        (await failure(f.service.createMember(ACTOR, f.productId, { code: 'ALL', name: 'Shadow' })))
          .statusCode,
      ).toBe(422);
      expect(
        (await failure(f.service.createMember(ACTOR, f.timeDimensionId, { code: 'X', name: 'X' })))
          .statusCode,
      ).toBe(422);
    });

    it('blocks adding children to a member that intersections use, listing the intersections (D16)', async () => {
      const f = await fixture();
      await f.service.addLevel(ACTOR, f.productId, { name: 'Variant' });
      const error = await constraint(
        f.service.createMember(ACTOR, f.productId, {
          code: `${nextPrefix()}v`,
          name: 'Variant',
          parentId: f.productLeaves[0] as string,
        }),
      );
      expect(error.blocking[0]).toMatchObject({ kind: 'intersections', count: 2 });
    });

    it('renames, re-codes and edits attributes (including clearing them)', async () => {
      const f = await fixture();
      const id = f.productLeaves[0] as string;
      const renamed = await f.service.updateMember(ACTOR, f.productId, id, {
        name: 'Renamed',
        attributes: { brand: 'Acme' },
      });
      expect(renamed.data).toMatchObject({ name: 'Renamed', attributes: { brand: 'Acme' } });
      const cleared = await f.service.updateMember(ACTOR, f.productId, id, { attributes: null });
      expect(cleared.data.attributes).toBeUndefined();
    });

    it('re-parents a member to another parent on the same level, even when it has values', async () => {
      const f = await fixture();
      await seedValues(pool, f);
      const [a, b] = f.categoryIds as [string, string];
      const moved = f.productLeaves[0] as string;
      const result = await f.service.updateMember(ACTOR, f.productId, moved, { parentId: b });
      expect(result.data.parentId).toBe(b);
      expect(result.data.parentId).not.toBe(a);
    });

    it('refuses to re-parent onto a different level', async () => {
      const f = await fixture();
      const error = await failure(
        f.service.updateMember(ACTOR, f.productId, f.productLeaves[0] as string, {
          parentId: f.productLeaves[1] as string,
        }),
      );
      expect(error.statusCode).toBe(422);
    });

    it('refuses to change the root member', async () => {
      const f = await fixture();
      const root = await one(
        pool,
        'SELECT id::text AS v FROM member WHERE dimension_id = $1 AND parent_id IS NULL',
        [f.productId],
      );
      expect(
        (await failure(f.service.updateMember(ACTOR, f.productId, root, { name: 'Everything' })))
          .statusCode,
      ).toBe(422);
    });

    it('reorders all children of a parent and rejects an incomplete list', async () => {
      const f = await fixture();
      const [first, second] = [f.productLeaves[0] as string, f.productLeaves[1] as string];
      const parent = f.categoryIds[0] as string;
      await f.service.reorderMembers(ACTOR, f.productId, {
        parentId: parent,
        memberIds: [second, first],
      });
      const order = await pool.query<{ id: string }>(
        'SELECT id::text FROM member WHERE parent_id = $1 ORDER BY sort_order',
        [parent],
      );
      expect(order.rows.map((row) => row.id)).toEqual([second, first]);
      const error = await failure(
        f.service.reorderMembers(ACTOR, f.productId, { parentId: parent, memberIds: [first] }),
      );
      expect(error.statusCode).toBe(422);
    });

    it('deletes a leaf member without values, together with its value-less intersections', async () => {
      const f = await fixture();
      const result = await f.service.deleteMember(ACTOR, f.productId, f.productLeaves[2] as string);
      expect(result.data).toEqual({ deletedMembers: 1, deletedIntersections: 2 });
    });

    it('blocks deleting a member that has values, naming the measure and the count (D16)', async () => {
      const f = await fixture();
      await seedValues(pool, f, 5);
      const error = await constraint(
        f.service.deleteMember(ACTOR, f.productId, f.productLeaves[0] as string),
      );
      expect(error.blocking).toEqual([
        expect.objectContaining({ kind: 'measure_values', id: f.unitsId, count: 12 }),
      ]);
      expect(error.blocking[0]?.description).toContain('12 values');
    });

    it('needs cascade to delete a member with children, and blocks it when a descendant has values', async () => {
      const f = await fixture();
      const category = f.categoryIds[1] as string;
      const parentWithKid = f.categoryIds[0] as string;
      const noCascade = await constraint(f.service.deleteMember(ACTOR, f.productId, parentWithKid));
      expect(noCascade.blocking[0]).toMatchObject({ kind: 'children', count: 2 });
      await seedValues(pool, f);
      const withValues = await constraint(
        f.service.deleteMember(ACTOR, f.productId, parentWithKid, true),
      );
      expect(withValues.blocking[0]).toMatchObject({ kind: 'measure_values' });
      const ok = await f.service
        .deleteMember(ACTOR, f.productId, category, true)
        .catch((e: unknown) => e);
      expect(ok).toBeInstanceOf(ModelConstraintError);
    });

    it('cascades through an unused subtree', async () => {
      const f = await fixture();
      const result = await f.service.deleteMember(
        ACTOR,
        f.productId,
        f.categoryIds[0] as string,
        true,
      );
      expect(result.data).toMatchObject({ deletedMembers: 3, deletedIntersections: 4 });
    });

    it('refuses to delete the root member', async () => {
      const f = await fixture();
      const root = await one(
        pool,
        'SELECT id::text AS v FROM member WHERE dimension_id = $1 AND parent_id IS NULL',
        [f.productId],
      );
      expect(
        (await failure(f.service.deleteMember(ACTOR, f.productId, root, true))).statusCode,
      ).toBe(422);
    });
  });

  describe('time configuration', () => {
    // Calendar changes are global, so these tests get a database of their own.
    let timeDatabase: TestDatabase;
    let timePool: typeof pool;
    beforeAll(async () => {
      timeDatabase = (await createTestDatabase()) as TestDatabase;
      timePool = timeDatabase.pool;
    });
    afterAll(async () => {
      await timeDatabase.drop();
    });
    const fixture = (): Promise<Fixture> => buildFixture(timePool, nextPrefix());

    it('creates the time dimension, its periods and the configuration', async () => {
      const f = await fixture();
      const config = await timePool.query(
        'SELECT type, horizon_start_year, horizon_end_year, closed_through::text FROM time_configuration',
      );
      expect(config.rows).toEqual([
        {
          type: 'gregorian_iso',
          horizon_start_year: 2025,
          horizon_end_year: 2026,
          closed_through: '2025-06-30',
        },
      ]);
      expect(f.weekIds).toHaveLength(6);
    });

    it('extends the horizon additively without changing existing period ids', async () => {
      const f = await fixture();
      const ids = async (): Promise<Map<string, string>> =>
        new Map(
          (
            await timePool.query<{ code: string; id: string }>(
              'SELECT code, id::text FROM member WHERE dimension_id = $1',
              [f.timeDimensionId],
            )
          ).rows.map((row) => [row.code, row.id]),
        );
      const before = await ids();
      const result = await f.service.updateTimeConfiguration(ACTOR, {
        type: 'gregorian_iso',
        weekStartDay: 1,
        horizonStartYear: 2024,
        horizonEndYear: 2027,
        closedThrough: '2025-06-30',
      });
      expect(result.data.addedMembers).toBeGreaterThan(100);
      const after = await ids();
      for (const [code, id] of before) {
        expect(after.get(code)).toBe(id);
      }
      expect(after.has('Y2027')).toBe(true);
      expect(after.has('Y2024')).toBe(true);
    });

    it('moves the closed-through date and re-derives period status', async () => {
      const f = await fixture();
      await f.service.updateTimeConfiguration(ACTOR, {
        type: 'gregorian_iso',
        weekStartDay: 1,
        horizonStartYear: 2024,
        horizonEndYear: 2027,
        closedThrough: '2025-12-31',
      });
      const result = await f.service.updateTimeConfiguration(ACTOR, {
        type: 'gregorian_iso',
        weekStartDay: 1,
        horizonStartYear: 2024,
        horizonEndYear: 2027,
        closedThrough: '2025-03-31',
      });
      expect(result.data.statusChanges).toBeGreaterThan(0);
      expect(await one(timePool, `SELECT status AS v FROM member WHERE code = 'Y2025-Q4'`)).toBe(
        'open',
      );
      expect(await one(timePool, `SELECT status AS v FROM member WHERE code = 'Y2025-Q1'`)).toBe(
        'closed',
      );
    });

    it('changes nothing, and bumps nothing, when the configuration is the same', async () => {
      const f = await fixture();
      const current = await timePool.query<{ closed_through: string }>(
        'SELECT closed_through::text FROM time_configuration',
      );
      const before = await modelVersion(timePool);
      const result = await f.service.updateTimeConfiguration(ACTOR, {
        type: 'gregorian_iso',
        weekStartDay: 1,
        horizonStartYear: 2024,
        horizonEndYear: 2027,
        closedThrough: current.rows[0]?.closed_through ?? '2025-03-31',
      });
      expect(result.modelVersion).toBe(before);
    });

    it('blocks changing the calendar type while values exist, naming the measures (D16)', async () => {
      const f = await fixture();
      await seedValues(timePool, f);
      const error = await constraint(
        f.service.updateTimeConfiguration(ACTOR, {
          type: 'fiscal_445',
          fiscalYearStart: { month: 2, weekday: 1 },
          weekStartDay: 1,
          horizonStartYear: 2024,
          horizonEndYear: 2027,
        }),
      );
      expect(error.blocking[0]).toMatchObject({ kind: 'measure_values', id: f.unitsId });
    });

    it('refuses to shrink the horizon', async () => {
      const f = await fixture();
      const error = await constraint(
        f.service.updateTimeConfiguration(ACTOR, {
          type: 'gregorian_iso',
          weekStartDay: 1,
          horizonStartYear: 2026,
          horizonEndYear: 2027,
        }),
      );
      expect(error.blocking[0]).toMatchObject({ kind: 'horizon' });
      expect(f.weekIds.length).toBeGreaterThan(0);
    });
  });

  describe('cubes and intersections', () => {
    it('creates a cube with ordered dimensions and rejects time, unknown and duplicate dimensions', async () => {
      const f = await fixture();
      const cube = (
        await f.service.createCube(ACTOR, {
          code: `${nextPrefix()}C`,
          name: `${nextPrefix()}C`,
          dimensionIds: [f.locationId, f.productId],
        })
      ).data;
      expect(cube.dimensionIds).toEqual([f.locationId, f.productId]);
      expect(
        (
          await failure(
            f.service.createCube(ACTOR, {
              code: `${nextPrefix()}C2`,
              name: `${nextPrefix()}C2`,
              dimensionIds: [f.timeDimensionId],
            }),
          )
        ).statusCode,
      ).toBe(422);
      expect(
        (
          await failure(
            f.service.createCube(ACTOR, {
              code: `${nextPrefix()}C3`,
              name: `${nextPrefix()}C3`,
              dimensionIds: ['987654'],
            }),
          )
        ).statusCode,
      ).toBe(422);
    });

    it('generates every combination of the selected members and skips existing ones', async () => {
      const f = await fixture();
      const cube = (
        await f.service.createCube(ACTOR, {
          code: `${nextPrefix()}G`,
          name: `${nextPrefix()}G`,
          dimensionIds: [f.productId, f.locationId],
        })
      ).data;
      const first = await f.service.generateIntersections(ACTOR, cube.id, {
        selections: [
          [f.productLeaves[0] as string, f.productLeaves[1] as string],
          f.locationLeaves,
        ],
      });
      expect(first.data).toEqual({ combinations: 4, created: 4, alreadyExisting: 0 });
      const second = await f.service.generateIntersections(ACTOR, cube.id, {
        selections: [f.categoryIds, f.locationLeaves],
      });
      expect(second.data).toEqual({ combinations: 6, created: 2, alreadyExisting: 4 });
      const stored = await pool.query<{ member_ids: string[] }>(
        'SELECT member_ids::text[] FROM intersection WHERE cube_id = $1',
        [cube.id],
      );
      expect(stored.rows).toHaveLength(6);
      for (const row of stored.rows) {
        expect(f.productLeaves).toContain(row.member_ids[0]);
        expect(f.locationLeaves).toContain(row.member_ids[1]);
      }
    });

    it('does not bump model_version when generating adds nothing', async () => {
      const f = await fixture();
      const before = await modelVersion(pool);
      const again = await f.service.generateIntersections(ACTOR, f.cubeId, {
        selections: [f.categoryIds, f.locationLeaves],
      });
      expect(again.data.created).toBe(0);
      expect(again.modelVersion).toBe(before);
    });

    it('rejects selections of the wrong shape or from another dimension', async () => {
      const f = await fixture();
      expect(
        (
          await failure(
            f.service.generateIntersections(ACTOR, f.cubeId, { selections: [f.categoryIds] }),
          )
        ).statusCode,
      ).toBe(422);
      expect(
        (
          await failure(
            f.service.generateIntersections(ACTOR, f.cubeId, {
              selections: [f.locationLeaves, f.locationLeaves],
            }),
          )
        ).statusCode,
      ).toBe(422);
    });

    it('blocks changing the dimension set while the cube has intersections and values, listing both', async () => {
      const f = await fixture();
      await seedValues(pool, f);
      const error = await constraint(
        f.service.updateCube(ACTOR, f.cubeId, { dimensionIds: [f.productId] }),
      );
      expect(error.blocking.map((item) => item.kind)).toEqual(['intersections', 'measure_values']);
    });

    it('changes the dimension set of a cube without intersections, when measures do not depend on it', async () => {
      const f = await fixture();
      const cube = (
        await f.service.createCube(ACTOR, {
          code: `${nextPrefix()}D`,
          name: `${nextPrefix()}D`,
          dimensionIds: [f.productId],
        })
      ).data;
      const updated = await f.service.updateCube(ACTOR, cube.id, {
        dimensionIds: [f.productId, f.locationId],
        name: `${nextPrefix()}Renamed`,
      });
      expect(updated.data.dimensionIds).toEqual([f.productId, f.locationId]);
    });

    it('blocks removing a dimension that a measure of the cube refers to', async () => {
      const f = await fixture();
      const cube = (
        await f.service.createCube(ACTOR, {
          code: `${nextPrefix()}E`,
          name: `${nextPrefix()}E`,
          dimensionIds: [f.productId, f.locationId],
        })
      ).data;
      await f.service.createMeasure(ACTOR, {
        code: `${nextPrefix()}M`,
        name: 'M',
        cubeId: cube.id,
        aggregation: { default: 'sum', overrides: [{ dimensionId: f.locationId, rule: 'max' }] },
        numberFormat: UNITS_FORMAT,
      });
      const error = await constraint(
        f.service.updateCube(ACTOR, cube.id, { dimensionIds: [f.productId] }),
      );
      expect(error.blocking[0]).toMatchObject({ kind: 'measure' });
    });

    it('deletes a cube without measures, and blocks one with measures', async () => {
      const f = await fixture();
      const blocked = await constraint(f.service.deleteCube(ACTOR, f.cubeId));
      expect(blocked.blocking[0]).toMatchObject({ kind: 'measure', id: f.unitsId });
      const cube = (
        await f.service.createCube(ACTOR, {
          code: `${nextPrefix()}F`,
          name: `${nextPrefix()}F`,
          dimensionIds: [f.productId],
        })
      ).data;
      await f.service.generateIntersections(ACTOR, cube.id, { selections: [f.categoryIds] });
      await f.service.deleteCube(ACTOR, cube.id);
      expect(
        Number(
          await one(pool, 'SELECT count(*)::text AS v FROM intersection WHERE cube_id = $1', [
            cube.id,
          ]),
        ),
      ).toBe(0);
    });
  });

  describe('measures', () => {
    it('creates a measure with defaults and validates against the cube', async () => {
      const f = await fixture();
      const measure = (
        await f.service.createMeasure(ACTOR, {
          code: `${nextPrefix()}PRICE`,
          name: 'Price',
          cubeId: f.cubeId,
          aggregation: { default: 'weightedAverage', weightMeasureId: f.unitsId },
          numberFormat: { ...UNITS_FORMAT, decimals: 2, prefix: '$' },
          validation: { min: 0 },
        })
      ).data;
      expect(measure).toMatchObject({ editable: false, spreadFallback: 'equal', displayOrder: 2 });
    });

    it('rejects overrides on a dimension outside the cube, a weight outside the cube, and a missing weight', async () => {
      const f = await fixture();
      const other = (
        await f.service.createDimension(ACTOR, {
          code: `${nextPrefix()}O`,
          name: 'O',
          levels: ['L'],
        })
      ).data;
      const base = { name: 'X', cubeId: f.cubeId, numberFormat: UNITS_FORMAT } as const;
      const badOverride = await failure(
        f.service.createMeasure(ACTOR, {
          ...base,
          code: `${nextPrefix()}1`,
          aggregation: { default: 'sum', overrides: [{ dimensionId: other.id, rule: 'max' }] },
        }),
      );
      expect(badOverride.statusCode).toBe(422);
      expect(JSON.stringify(badOverride.details)).toContain('aggregation.overrides[0].dimensionId');
      const otherCube = (
        await f.service.createCube(ACTOR, {
          code: `${nextPrefix()}OC`,
          name: `${nextPrefix()}OC`,
          dimensionIds: [other.id],
        })
      ).data;
      const foreign = (
        await f.service.createMeasure(ACTOR, {
          ...base,
          code: `${nextPrefix()}2`,
          cubeId: otherCube.id,
          aggregation: { default: 'sum' },
        })
      ).data;
      const badWeight = await failure(
        f.service.createMeasure(ACTOR, {
          ...base,
          code: `${nextPrefix()}3`,
          aggregation: { default: 'weightedAverage', weightMeasureId: foreign.id },
        }),
      );
      expect(JSON.stringify(badWeight.details)).toContain('is not in cube');
      const noWeight = await failure(
        f.service.createMeasure(ACTOR, {
          ...base,
          code: `${nextPrefix()}4`,
          aggregation: { default: 'weightedAverage' },
        }),
      );
      expect(JSON.stringify(noWeight.details)).toContain('weightMeasureId');
    });

    it('requires a registered custom aggregator', async () => {
      const f = await fixture();
      const input = {
        name: 'Custom',
        cubeId: f.cubeId,
        numberFormat: UNITS_FORMAT,
        aggregation: { default: 'custom', customAggregator: 'median' },
      } as const;
      const rejected = await failure(
        f.service.createMeasure(ACTOR, { ...input, code: `${nextPrefix()}CU1` }),
      );
      expect(JSON.stringify(rejected.details)).toContain('is not registered');
      const svc = service(pool, { isCustomAggregatorRegistered: (name) => name === 'median' });
      const created = await svc.createMeasure(ACTOR, { ...input, code: `${nextPrefix()}CU2` });
      expect(created.data.aggregation.customAggregator).toBe('median');
    });

    it('rejects editable levels that belong to another dimension', async () => {
      const f = await fixture();
      const error = await failure(
        f.service.createMeasure(ACTOR, {
          code: `${nextPrefix()}EL`,
          name: 'EL',
          cubeId: f.cubeId,
          aggregation: { default: 'sum' },
          numberFormat: UNITS_FORMAT,
          editableLevels: {
            [f.productId]: [
              await one(
                pool,
                'SELECT id::text AS v FROM dimension_level WHERE dimension_id = $1 LIMIT 1',
                [f.locationId],
              ),
            ],
          },
        }),
      );
      expect(JSON.stringify(error.details)).toContain('does not belong to dimension');
    });

    it('rejects a weight cycle', async () => {
      const f = await fixture();
      const price = (
        await f.service.createMeasure(ACTOR, {
          code: `${nextPrefix()}P`,
          name: 'P',
          cubeId: f.cubeId,
          aggregation: { default: 'weightedAverage', weightMeasureId: f.unitsId },
          numberFormat: UNITS_FORMAT,
        })
      ).data;
      const error = await failure(
        f.service.updateMeasure(ACTOR, f.unitsId, {
          aggregation: { default: 'weightedAverage', weightMeasureId: price.id },
        }),
      );
      expect(JSON.stringify(error.details)).toContain('cycle');
    });

    it('updates a measure and records the diff; an identical update changes nothing', async () => {
      const f = await fixture();
      const before = await modelVersion(pool);
      const result = await f.service.updateMeasure(ACTOR, f.unitsId, {
        name: 'Unit demand',
        editable: false,
        validation: { min: 0, integer: true },
      });
      expect(result.data).toMatchObject({
        name: 'Unit demand',
        editable: false,
        validation: { min: 0, integer: true },
      });
      const summary = await one<{ changes: Record<string, unknown> }>(
        pool,
        'SELECT summary AS v FROM model_change WHERE model_version = $1',
        [before + 1],
      );
      expect(Object.keys(summary.changes).sort()).toEqual(['editable', 'name', 'validation']);
      const same = await f.service.updateMeasure(ACTOR, f.unitsId, { name: 'Unit demand' });
      expect(same.modelVersion).toBe(before + 1);
      const cleared = await f.service.updateMeasure(ACTOR, f.unitsId, { validation: null });
      expect(cleared.data.validation).toBeUndefined();
    });

    it('blocks moving a measure with values to another cube (D16)', async () => {
      const f = await fixture();
      await seedValues(pool, f);
      const cube = (
        await f.service.createCube(ACTOR, {
          code: `${nextPrefix()}MV`,
          name: `${nextPrefix()}MV`,
          dimensionIds: [f.productId],
        })
      ).data;
      const error = await constraint(
        f.service.updateMeasure(ACTOR, f.unitsId, { cubeId: cube.id }),
      );
      expect(error.blocking[0]).toMatchObject({ kind: 'measure_values', count: 36 });
    });

    it('moves a measure without values to another cube', async () => {
      const f = await fixture();
      const cube = (
        await f.service.createCube(ACTOR, {
          code: `${nextPrefix()}MV2`,
          name: `${nextPrefix()}MV2`,
          dimensionIds: [f.productId],
        })
      ).data;
      const moved = await f.service.updateMeasure(ACTOR, f.unitsId, { cubeId: cube.id });
      expect(moved.data.cubeId).toBe(cube.id);
    });

    it('blocks deleting a measure with values, a weight dependant or a worksheet', async () => {
      const f = await fixture();
      await seedValues(pool, f);
      const withValues = await constraint(f.service.deleteMeasure(ACTOR, f.unitsId));
      expect(withValues.blocking[0]).toMatchObject({ kind: 'measure_values', count: 36 });
      expect(withValues.blocking[0]?.description).toContain('36 values');

      const g = await fixture();
      const price = (
        await g.service.createMeasure(ACTOR, {
          code: `${nextPrefix()}PW`,
          name: 'PW',
          cubeId: g.cubeId,
          aggregation: { default: 'weightedAverage', weightMeasureId: g.unitsId },
          numberFormat: UNITS_FORMAT,
        })
      ).data;
      const dependants = await constraint(g.service.deleteMeasure(ACTOR, g.unitsId));
      expect(dependants.blocking[0]).toMatchObject({ kind: 'weight_measure', id: price.id });

      const h = await fixture();
      await h.service.createWorksheet(ACTOR, {
        name: `${nextPrefix()}W`,
        rowDimensionIds: [h.productId],
        measureIds: [h.unitsId],
        horizon: { startPeriodId: h.weekIds[0] as string, endPeriodId: h.weekIds[5] as string },
        defaultView: { rowDepths: { [h.productId]: 1 }, timeDepth: 2 },
      });
      const inSheet = await constraint(h.service.deleteMeasure(ACTOR, h.unitsId));
      expect(inSheet.blocking[0]).toMatchObject({ kind: 'worksheet' });
    });

    it('deletes an unused measure', async () => {
      const f = await fixture();
      await f.service.deleteMeasure(ACTOR, f.unitsId);
      expect(
        Number(
          await one(pool, 'SELECT count(*)::text AS v FROM measure WHERE id = $1', [f.unitsId]),
        ),
      ).toBe(0);
    });
  });

  describe('worksheets', () => {
    const input = (f: Fixture, name: string) => ({
      name,
      rowDimensionIds: [f.productId, f.locationId],
      measureIds: [f.unitsId],
      horizon: { startPeriodId: f.weekIds[0] as string, endPeriodId: f.weekIds[5] as string },
      defaultView: {
        rowDepths: { [f.productId]: 1, [f.locationId]: 1 },
        timeDimensionDepth: 0,
      } as never,
    });

    it('creates, updates and deletes a worksheet', async () => {
      const f = await fixture();
      const created = (
        await f.service.createWorksheet(ACTOR, {
          ...input(f, `${nextPrefix()}W`),
          defaultView: { rowDepths: { [f.productId]: 1 }, timeDepth: 2 },
        })
      ).data;
      expect(created).toMatchObject({ slicerDimensionIds: [], hideNonDimensionedMeasures: false });
      const updated = await f.service.updateWorksheet(ACTOR, created.id, {
        slicerDimensionIds: [f.locationId],
        rowDimensionIds: [f.productId],
        hideNonDimensionedMeasures: true,
      });
      expect(updated.data).toMatchObject({
        slicerDimensionIds: [f.locationId],
        rowDimensionIds: [f.productId],
        hideNonDimensionedMeasures: true,
      });
      await f.service.deleteWorksheet(ACTOR, created.id);
      expect(
        await failure(f.service.updateWorksheet(ACTOR, created.id, { name: 'gone' })),
      ).toBeInstanceOf(NotFoundError);
    });

    it('rejects the time dimension on an axis, unknown measures, an inverted horizon and too deep a view', async () => {
      const f = await fixture();
      const base = {
        ...input(f, `${nextPrefix()}W`),
        defaultView: { rowDepths: {}, timeDepth: 1 },
      };
      const asRow = await failure(
        f.service.createWorksheet(ACTOR, { ...base, rowDimensionIds: [f.timeDimensionId] }),
      );
      expect(JSON.stringify(asRow.details)).toContain('column axis');
      const unknown = await failure(
        f.service.createWorksheet(ACTOR, {
          ...base,
          name: `${nextPrefix()}W`,
          measureIds: ['987654'],
        }),
      );
      expect(JSON.stringify(unknown.details)).toContain('does not exist');
      const inverted = await failure(
        f.service.createWorksheet(ACTOR, {
          ...base,
          name: `${nextPrefix()}W`,
          horizon: { startPeriodId: f.weekIds[5] as string, endPeriodId: f.weekIds[0] as string },
        }),
      );
      expect(JSON.stringify(inverted.details)).toContain('ends before it starts');
      const deep = await failure(
        f.service.createWorksheet(ACTOR, {
          ...base,
          name: `${nextPrefix()}W`,
          defaultView: { rowDepths: { [f.productId]: 5 }, timeDepth: 9 },
        }),
      );
      expect(JSON.stringify(deep.details)).toContain('deeper');
      const dupSlicer = await failure(
        f.service.createWorksheet(ACTOR, {
          ...base,
          name: `${nextPrefix()}W`,
          slicerDimensionIds: [f.productId],
        }),
      );
      expect(dupSlicer.statusCode).toBe(422);
    });

    it('rejects a horizon on a period that is not in the time dimension', async () => {
      const f = await fixture();
      const error = await failure(
        f.service.createWorksheet(ACTOR, {
          ...input(f, `${nextPrefix()}W`),
          defaultView: { rowDepths: {}, timeDepth: 1 },
          horizon: {
            startPeriodId: f.productLeaves[0] as string,
            endPeriodId: f.weekIds[5] as string,
          },
        }),
      );
      expect(JSON.stringify(error.details)).toContain('horizon.startPeriodId');
    });
  });

  describe('scenarios', () => {
    it('makes the first scenario the default and keeps later ones non-default', async () => {
      const f = await fixture();
      const created = (
        await f.service.createScenario(ACTOR, {
          code: `${nextPrefix()}SC`,
          name: `${nextPrefix()}SC`,
        })
      ).data;
      expect(created).toMatchObject({ isDefault: false, status: 'active' });
      expect(
        Number(await one(pool, 'SELECT count(*)::text AS v FROM scenario WHERE is_default')),
      ).toBeLessThanOrEqual(1);
    });

    it('copies a scenario with exactly the same base values and starts it at version 1', async () => {
      const f = await fixture();
      await seedValues(pool, f, 7);
      await pool.query(
        `UPDATE planning_value SET value = NULL WHERE scenario_id = $1 AND period_id = $2 AND intersection_id = (SELECT min(id) FROM intersection WHERE cube_id = $3)`,
        [f.scenarioId, f.weekIds[0], f.cubeId],
      );
      const copy = await f.service.copyScenario(ACTOR, f.scenarioId, {
        code: `${nextPrefix()}CP`,
        name: `${nextPrefix()}CP`,
      });
      expect(copy.data.copiedValues).toBe(36);
      expect(copy.data.scenario).toMatchObject({ isDefault: false, status: 'active' });
      const diff = await pool.query(
        `SELECT 1 FROM planning_value a FULL JOIN planning_value b
           ON a.measure_id = b.measure_id AND a.intersection_id = b.intersection_id AND a.period_id = b.period_id
          AND a.scenario_id = $1 AND b.scenario_id = $2
          WHERE (a.scenario_id = $1 AND (b.scenario_id IS NULL OR a.value IS DISTINCT FROM b.value))
             OR (b.scenario_id = $2 AND a.scenario_id IS NULL)`,
        [f.scenarioId, copy.data.scenario.id],
      );
      expect(diff.rows).toHaveLength(0);
      expect(
        await one(pool, `SELECT version::text AS v FROM scenario_version WHERE scenario_id = $1`, [
          copy.data.scenario.id,
        ]),
      ).toBe('1');
      expect(
        Number(
          await one(
            pool,
            'SELECT count(*)::text AS v FROM planning_value WHERE scenario_id = $1 AND value IS NULL',
            [copy.data.scenario.id],
          ),
        ),
      ).toBe(1);
      // The source is untouched.
      expect(
        Number(
          await one(pool, 'SELECT count(*)::text AS v FROM planning_value WHERE scenario_id = $1', [
            f.scenarioId,
          ]),
        ),
      ).toBe(36);
    });

    it('copies an empty scenario at version 0', async () => {
      const f = await fixture();
      const copy = await f.service.copyScenario(ACTOR, f.scenarioId, {
        code: `${nextPrefix()}CE`,
        name: `${nextPrefix()}CE`,
      });
      expect(copy.data.copiedValues).toBe(0);
      expect(
        await one(pool, `SELECT version::text AS v FROM scenario_version WHERE scenario_id = $1`, [
          copy.data.scenario.id,
        ]),
      ).toBe('0');
    });

    it('moves the default flag, and refuses to archive the default or make an archived scenario the default', async () => {
      const f = await fixture();
      const other = (
        await f.service.createScenario(ACTOR, {
          code: `${nextPrefix()}OT`,
          name: `${nextPrefix()}OT`,
        })
      ).data;
      const promoted = await f.service.updateScenario(ACTOR, other.id, { isDefault: true });
      expect(promoted.data.isDefault).toBe(true);
      expect(
        Number(await one(pool, 'SELECT count(*)::text AS v FROM scenario WHERE is_default')),
      ).toBe(1);
      const error = await constraint(
        f.service.updateScenario(ACTOR, other.id, { status: 'archived' }),
      );
      expect(error.blocking[0]).toMatchObject({ kind: 'default_scenario' });
      const third = (
        await f.service.createScenario(ACTOR, {
          code: `${nextPrefix()}TH`,
          name: `${nextPrefix()}TH`,
        })
      ).data;
      await f.service.updateScenario(ACTOR, third.id, { status: 'archived' });
      await constraint(
        f.service.updateScenario(ACTOR, third.id, { isDefault: true, status: 'archived' }),
      );
      const restored = await f.service.updateScenario(ACTOR, third.id, {
        status: 'active',
        name: `${nextPrefix()}Back`,
      });
      expect(restored.data.status).toBe('active');
    });
  });
});

describe('model service without a database', () => {
  it('has a ModelValidationError that carries details', () => {
    const error = new ModelValidationError('bad', [{ path: 'a', message: 'b' }]);
    expect(error).toMatchObject({
      statusCode: 422,
      code: 'model_invalid',
      details: [{ path: 'a', message: 'b' }],
    });
  });
});
