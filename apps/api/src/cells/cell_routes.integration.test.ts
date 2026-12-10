import { createAggregatorRegistry, defineAggregator } from '@demandpro/aggregation';
import { CellQueryResultSchema, ErrorEnvelopeSchema, type CellQuery } from '@demandpro/domain';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app';
import { createTestDatabase, type TestDatabase } from '../db/test_database';
import { ACTOR, UNITS_FORMAT, buildFixture, one, type Fixture } from '../model/test_support';

const database: TestDatabase | undefined = await createTestDatabase();

interface MemberNode {
  id: string;
  parent: string | null;
  leaf: boolean;
}

describe.skipIf(database === undefined)('POST /api/cells/query', () => {
  const pool = database?.pool as NonNullable<typeof database>['pool'];
  let app: FastifyInstance;
  let f: Fixture;
  let rowsWorksheet: string;
  let slicerWorksheet: string;
  let d15Worksheet: string;
  let readOnlyId: string;
  let leafOnlyId: string;
  let maxId: string;
  let priceId: string;
  let productRoot: string;
  let locationRoot: string;
  let productNodes: MemberNode[];
  let locationNodes: MemberNode[];
  /** value by intersection member ids "p,l" and week id. */
  const cells = new Map<string, number>();

  const post = async (body: unknown) =>
    app.inject({ method: 'POST', url: '/api/cells/query', payload: body as object });

  async function nodes(dimensionId: string): Promise<MemberNode[]> {
    const result = await pool.query<{ id: string; parent_id: string | null; is_leaf: boolean }>(
      'SELECT id::text, parent_id::text, is_leaf FROM member WHERE dimension_id = $1',
      [dimensionId],
    );
    return result.rows.map((r) => ({ id: r.id, parent: r.parent_id, leaf: r.is_leaf }));
  }

  /** Leaf descendants of a member (itself when it is a leaf). */
  function leavesUnder(all: MemberNode[], id: string): string[] {
    const node = all.find((n) => n.id === id) as MemberNode;
    if (node.leaf) return [id];
    return all.filter((n) => n.parent === id).flatMap((n) => leavesUnder(all, n.id));
  }

  /** The independent oracle: sum the stored base values under a member pair and period. */
  function oracle(product: string, location: string, weeks: string[]): number | null {
    const ps = new Set(leavesUnder(productNodes, product));
    const ls = new Set(leavesUnder(locationNodes, location));
    let total = 0;
    let any = false;
    for (const [key, value] of cells) {
      const [p, l, w] = key.split(',') as [string, string, string];
      if (ps.has(p) && ls.has(l) && weeks.includes(w)) {
        total += value;
        any = true;
      }
    }
    return any ? total : null;
  }

  beforeAll(async () => {
    f = await buildFixture(pool, 'CQ_');
    productNodes = await nodes(f.productId);
    locationNodes = await nodes(f.locationId);
    productRoot = productNodes.find((n) => n.parent === null)?.id as string;
    locationRoot = locationNodes.find((n) => n.parent === null)?.id as string;

    // Distinct values per base cell, so any wrong scope changes the answer. One cell stays null.
    const intersections = await pool.query<{ id: string; member_ids: string[] }>(
      'SELECT id::text, member_ids::text[] AS member_ids FROM intersection WHERE cube_id = $1 ORDER BY id',
      [f.cubeId],
    );
    let counter = 1;
    for (const [i, row] of intersections.rows.entries()) {
      for (const [w, week] of f.weekIds.entries()) {
        if (i === 0 && w === 0) continue;
        const value = counter++ * 3 + 0.5;
        cells.set(`${row.member_ids.join(',')},${week}`, value);
        await pool.query(
          `INSERT INTO planning_value (scenario_id, measure_id, intersection_id, period_id, value, version)
           VALUES ($1, $2, $3, $4, $5, 1)`,
          [f.scenarioId, f.unitsId, row.id, week, value],
        );
      }
    }
    await pool.query('UPDATE scenario_version SET version = 1 WHERE scenario_id = $1', [
      f.scenarioId,
    ]);

    const addMeasure = async (
      code: string,
      cubeId: string,
      aggregation: object,
      editable: boolean,
      editableLevels: object | null = null,
    ): Promise<string> =>
      one(
        pool,
        `INSERT INTO measure (code, name, cube_id, aggregation, editable, editable_levels, number_format)
         VALUES ($1, $1, $2, $3::jsonb, $4, $5::jsonb, $6::jsonb) RETURNING id::text AS v`,
        [
          code,
          cubeId,
          JSON.stringify(aggregation),
          editable,
          editableLevels === null ? null : JSON.stringify(editableLevels),
          JSON.stringify(UNITS_FORMAT),
        ],
      );
    readOnlyId = await addMeasure('CQ_RO', f.cubeId, { default: 'sum' }, false);
    // Editable only at the product leaf level (level index 2 = depth 1 + root).
    leafOnlyId = await addMeasure('CQ_LEAF', f.cubeId, { default: 'sum' }, true, {
      [f.productId]: [f.productLevelIds[1]],
    });
    maxId = await addMeasure(
      'CQ_OPAQUE',
      f.cubeId,
      { default: 'custom', customAggregator: 'opaque' },
      true,
    );

    // D15: a Price measure over Product only.
    const priceCube = (
      await f.service.createCube(ACTOR, {
        code: 'CQ_PRICES',
        name: 'CQ Prices',
        dimensionIds: [f.productId],
      })
    ).data;
    await f.service.generateIntersections(ACTOR, priceCube.id, { selections: [f.productLeaves] });
    priceId = await addMeasure('CQ_PRICE', priceCube.id, { default: 'average' }, true);
    await pool.query(
      `INSERT INTO planning_value (scenario_id, measure_id, intersection_id, period_id, value, version)
       SELECT $1, $2, i.id, $4, 100 + i.member_ids[1] % 7, 1 FROM intersection i WHERE i.cube_id = $3`,
      [f.scenarioId, priceId, priceCube.id, f.weekIds[0]],
    );

    const sheet = async (
      name: string,
      rows: string[],
      slicers: string[],
      measureIds: string[],
    ): Promise<string> =>
      (
        await f.service.createWorksheet(ACTOR, {
          name,
          rowDimensionIds: rows,
          slicerDimensionIds: slicers,
          measureIds,
          horizon: {
            startPeriodId: f.weekIds[0] as string,
            endPeriodId: f.weekIds[5] as string,
          },
          defaultView: { rowDepths: Object.fromEntries(rows.map((r) => [r, 1])), timeDepth: 1 },
          hideNonDimensionedMeasures: false,
        })
      ).data.id;
    const everyMeasure = [f.unitsId, readOnlyId, leafOnlyId, maxId, priceId];
    rowsWorksheet = await sheet('CQ rows', [f.productId, f.locationId], [], everyMeasure);
    slicerWorksheet = await sheet('CQ slicer', [f.productId], [f.locationId], everyMeasure);
    d15Worksheet = await sheet('CQ d15', [f.productId, f.locationId], [], [priceId]);

    const registry = createAggregatorRegistry().register(
      'opaque',
      defineAggregator<number>({
        id: 'opaque',
        init: () => 0,
        add: (state, value) => state + (value ?? 0),
        merge: (a, b) => a + b,
        finalize: (state) => state,
        ordered: false,
        homogeneous: false,
      }),
    );
    app = buildApp({}, { pool, aggregators: registry });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await database?.drop();
  });

  const query = (overrides: Partial<CellQuery>): CellQuery => ({
    scenarioId: f.scenarioId,
    worksheetId: rowsWorksheet,
    rows: [],
    slicers: {},
    measureIds: [f.unitsId],
    periodIds: [],
    ...overrides,
  });

  it('matches the independent oracle for every level combination and period', async () => {
    const products = productNodes.map((n) => n.id);
    const locations = locationNodes.map((n) => n.id);
    // A single week, the first three weeks and every week (periods are queried at week level).
    const periodSets = [[f.weekIds[0]], f.weekIds.slice(0, 3), f.weekIds] as string[][];
    const rows = products.flatMap((p) =>
      locations.map((l) => ({ members: { [f.productId]: p, [f.locationId]: l } })),
    );
    expect(rows.length).toBe(6 * 4);

    const response = await post(query({ rows, periodIds: f.weekIds }));
    expect(response.statusCode).toBe(200);
    const body = CellQueryResultSchema.parse(response.json());
    expect(body.versions.scenario).toBe(1);
    rows.forEach((row, r) => {
      f.weekIds.forEach((week, w) => {
        expect(body.values[r]?.[0]?.[w] ?? null).toBe(
          oracle(row.members[f.productId] as string, row.members[f.locationId] as string, [week]),
        );
      });
    });
    // Multi-week sums come from querying each set's weeks and adding the cells.
    for (const set of periodSets) {
      rows.forEach((row, r) => {
        const sum = set.reduce(
          (acc, week) => acc + (body.values[r]?.[0]?.[f.weekIds.indexOf(week)] ?? 0),
          0,
        );
        const expected = oracle(
          row.members[f.productId] as string,
          row.members[f.locationId] as string,
          set,
        );
        expect(sum).toBeCloseTo(expected ?? 0, 6);
      });
    }
  });

  it('answers period aggregates (month, year) like the sum of their weeks', async () => {
    const months = await pool.query<{ id: string }>(
      `SELECT m.id::text FROM member m JOIN dimension_level l ON l.id = m.level_id
        WHERE m.dimension_id = $1 AND l.depth IN (0, 2)`,
      [f.timeDimensionId],
    );
    const rootRow = { members: { [f.productId]: productRoot, [f.locationId]: locationRoot } };
    const response = await post(
      query({ rows: [rootRow], periodIds: [...months.rows.map((m) => m.id), ...f.weekIds] }),
    );
    expect(response.statusCode).toBe(200);
    const values = CellQueryResultSchema.parse(response.json()).values[0]?.[0] as Array<
      number | null
    >;
    const total = oracle(productRoot, locationRoot, f.weekIds) as number;
    // Every seeded week is in 2025: the year holds all of it, and so do the weeks added together.
    expect(values.slice(months.rows.length).reduce((a, b) => (a ?? 0) + (b ?? 0), 0)).toBeCloseTo(
      total,
      6,
    );
    expect(Math.max(...values.map((v) => v ?? 0))).toBeCloseTo(total, 6);
  });

  it('returns null, not zero, for a cell with no data', async () => {
    const first = (
      await pool.query<{ member_ids: string[] }>(
        'SELECT member_ids::text[] AS member_ids FROM intersection WHERE cube_id = $1 ORDER BY id LIMIT 1',
        [f.cubeId],
      )
    ).rows[0] as { member_ids: string[] };
    const response = await post(
      query({
        rows: [
          {
            members: {
              [f.productId]: first.member_ids[0] as string,
              [f.locationId]: first.member_ids[1] as string,
            },
          },
        ],
        periodIds: [f.weekIds[0] as string, f.weekIds[1] as string],
      }),
    );
    const values = CellQueryResultSchema.parse(response.json()).values[0]?.[0];
    expect(values?.[0]).toBeNull();
    expect(values?.[1]).not.toBeNull();
  });

  it('uses slicers for dimensions that are not on the row', async () => {
    const [site1, site2] = f.locationLeaves as [string, string];
    const rows = productNodes.map((n) => ({ members: { [f.productId]: n.id } }));
    for (const site of [site1, site2]) {
      const response = await post(
        query({
          worksheetId: slicerWorksheet,
          rows,
          slicers: { [f.locationId]: site },
          periodIds: f.weekIds,
        }),
      );
      const body = CellQueryResultSchema.parse(response.json());
      rows.forEach((row, r) => {
        const expected = oracle(row.members[f.productId] as string, site, f.weekIds);
        const actual = (body.values[r]?.[0] as Array<number | null>).reduce<number | null>(
          (acc, v) => (v === null ? acc : (acc ?? 0) + v),
          null,
        );
        expect(actual).toBeCloseTo(expected ?? 0, 6);
      });
    }
    // No slicer selected means the whole of Location.
    const all = await post(
      query({
        worksheetId: slicerWorksheet,
        rows: [{ members: { [f.productId]: productRoot } }],
        periodIds: f.weekIds,
      }),
    );
    const total = (CellQueryResultSchema.parse(all.json()).values[0]?.[0] as number[]).reduce(
      (a, b) => a + b,
      0,
    );
    expect(total).toBeCloseTo(oracle(productRoot, locationRoot, f.weekIds) as number, 6);
  });

  it('flags measures not defined over a row dimension and returns their product-level value (D15)', async () => {
    const leaf = f.productLeaves[0] as string;
    const rows = f.locationLeaves.map((site) => ({
      members: { [f.productId]: leaf, [f.locationId]: site },
    }));
    const response = await post(
      query({
        worksheetId: d15Worksheet,
        rows,
        measureIds: [priceId],
        periodIds: [f.weekIds[0] as string],
      }),
    );
    const body = CellQueryResultSchema.parse(response.json());
    const price = 100 + (Number(leaf) % 7);
    expect(body.values.map((r) => r[0]?.[0])).toEqual([price, price]);
    for (const metaRow of body.meta) {
      expect(metaRow[0]).toEqual({ editable: true, nonDimensioned: [f.locationId] });
    }
  });

  it('is the sole authority on editability, with a reason', async () => {
    const category = f.categoryIds[0] as string;
    const leaf = f.productLeaves[0] as string;
    const site = f.locationLeaves[0] as string;
    const measureIds = [f.unitsId, readOnlyId, leafOnlyId, maxId];
    const rows = [
      { members: { [f.productId]: leaf, [f.locationId]: site } },
      { members: { [f.productId]: category, [f.locationId]: site } },
    ];
    const response = await post(query({ rows, measureIds, periodIds: [f.weekIds[1] as string] }));
    const { meta } = CellQueryResultSchema.parse(response.json());
    // Single intersection: editable except the read-only measure.
    expect(meta[0]).toEqual([
      { editable: true },
      { editable: false, reason: 'read_only_measure' },
      { editable: true },
      { editable: true },
    ]);
    // Several intersections: the level-restricted and the non-spreadable measures are not editable.
    expect(meta[1]).toEqual([
      { editable: true },
      { editable: false, reason: 'read_only_measure' },
      { editable: false, reason: 'level_not_editable' },
      { editable: false, reason: 'not_spreadable' },
    ]);
  });

  it('lists the periods that are fully closed', async () => {
    // closed_through 2025-06-30: the first weeks of 2025 are closed; the 2026 horizon is open.
    const open = await one(
      pool,
      `SELECT m.id::text AS v FROM member m JOIN dimension_level l ON l.id = m.level_id
        WHERE m.dimension_id = $1 AND l.depth = 3 AND m.status = 'open' ORDER BY m.sort_order LIMIT 1`,
      [f.timeDimensionId],
    );
    const year2026 = await one(
      pool,
      `SELECT m.id::text AS v FROM member m JOIN dimension_level l ON l.id = m.level_id
        WHERE m.dimension_id = $1 AND l.depth = 0 AND m.code LIKE '%2026%'`,
      [f.timeDimensionId],
    ).catch(() => undefined);
    const rootRow = { members: { [f.productId]: productRoot, [f.locationId]: locationRoot } };
    const response = await post(
      query({
        rows: [rootRow],
        periodIds: [...f.weekIds, open, ...(year2026 === undefined ? [] : [year2026])],
      }),
    );
    const body = CellQueryResultSchema.parse(response.json());
    expect(body.lockedPeriods).toEqual(f.weekIds);
    expect(body.lockedPeriods).not.toContain(open);
  });

  it('catches up to a changed scenario version', async () => {
    const leafRow = (
      await pool.query<{ id: string; member_ids: string[] }>(
        'SELECT id::text, member_ids::text[] AS member_ids FROM intersection WHERE cube_id = $1 ORDER BY id LIMIT 1 OFFSET 1',
        [f.cubeId],
      )
    ).rows[0] as { id: string; member_ids: string[] };
    const body = query({
      rows: [
        {
          members: {
            [f.productId]: leafRow.member_ids[0] as string,
            [f.locationId]: leafRow.member_ids[1] as string,
          },
        },
      ],
      periodIds: [f.weekIds[0] as string],
    });
    const before = CellQueryResultSchema.parse((await post(body)).json());
    await pool.query(
      `UPDATE planning_value SET value = 9999, version = 2
        WHERE scenario_id = $1 AND measure_id = $2 AND intersection_id = $3 AND period_id = $4`,
      [f.scenarioId, f.unitsId, leafRow.id, f.weekIds[0]],
    );
    await pool.query('UPDATE scenario_version SET version = 2 WHERE scenario_id = $1', [
      f.scenarioId,
    ]);
    const after = CellQueryResultSchema.parse((await post(body)).json());
    expect(before.values[0]?.[0]?.[0]).not.toBe(9999);
    expect(after.values[0]?.[0]?.[0]).toBe(9999);
    expect(after.versions.scenario).toBe(2);
  });

  describe('request validation and caps', () => {
    const rejected = async (body: unknown, status: number, code: string) => {
      const response = await post(body);
      expect(response.statusCode).toBe(status);
      const envelope = ErrorEnvelopeSchema.parse(response.json());
      expect(envelope.error.code).toBe(code);
    };

    it('rejects more than 500 rows, 30 measures or 400 periods', async () => {
      await rejected(
        query({ rows: Array.from({ length: 501 }, () => ({ members: {} })) }),
        400,
        'validation_error',
      );
      await rejected(
        query({ measureIds: Array.from({ length: 31 }, (_, i) => String(i + 1)) }),
        400,
        'validation_error',
      );
      await rejected(
        query({ periodIds: Array.from({ length: 401 }, (_, i) => String(i + 1)) }),
        400,
        'validation_error',
      );
    });

    it('accepts exactly the caps', async () => {
      const rows = Array.from({ length: 500 }, () => ({
        members: { [f.productId]: productRoot, [f.locationId]: locationRoot },
      }));
      const response = await post(query({ rows, periodIds: [f.weekIds[0] as string] }));
      expect(response.statusCode).toBe(200);
      expect(CellQueryResultSchema.parse(response.json()).values).toHaveLength(500);
    });

    it('rejects unknown scenarios and worksheets with 404', async () => {
      await rejected(query({ scenarioId: '999999' }), 404, 'not_found');
      await rejected(query({ worksheetId: '999999' }), 404, 'not_found');
    });

    it('rejects measures, dimensions, members and periods outside the request scope', async () => {
      await rejected(
        query({ worksheetId: d15Worksheet, measureIds: [f.unitsId] }),
        400,
        'validation_error',
      );
      await rejected(
        query({ rows: [{ members: { '999999': productRoot } }] }),
        400,
        'validation_error',
      );
      await rejected(query({ slicers: { [f.locationId]: locationRoot } }), 400, 'validation_error');
      await rejected(
        query({ rows: [{ members: { [f.productId]: locationRoot } }] }),
        400,
        'validation_error',
      );
      await rejected(
        query({ rows: [{ members: {} }], periodIds: ['999999'] }),
        400,
        'validation_error',
      );
      await rejected({ nonsense: true }, 400, 'validation_error');
    });

    it('answers an empty query', async () => {
      const response = await post(query({ rows: [{ members: {} }], measureIds: [] }));
      expect(response.statusCode).toBe(200);
      expect(CellQueryResultSchema.parse(response.json())).toMatchObject({
        values: [[]],
        meta: [[]],
        lockedPeriods: [],
      });
    });
  });
});
