import type { MeasureDefinition } from '@demandpro/domain';
import type pg from 'pg';
import { ModelService } from './model_service';
import type { ModelServiceOptions } from './transaction';

export const ACTOR = 'admin@example.test';

export const UNITS_FORMAT = {
  decimals: 0,
  thousandsSeparator: true,
  negativeStyle: 'minus',
  nullDisplay: '—',
} as const;

export interface Fixture {
  service: ModelService;
  timeDimensionId: string;
  productId: string;
  locationId: string;
  /** Leaf product ids, then leaf location ids. */
  productLeaves: string[];
  locationLeaves: string[];
  categoryIds: string[];
  productLevelIds: string[];
  cubeId: string;
  unitsId: string;
  scenarioId: string;
  weekIds: string[];
}

export function service(pool: pg.Pool, options: ModelServiceOptions = {}): ModelService {
  return new ModelService(pool, options);
}

export async function one<T = string>(
  pool: pg.Pool,
  text: string,
  values: unknown[] = [],
): Promise<T> {
  const result = await pool.query<{ v: T }>(text, values);
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error(`no row returned by: ${text}`);
  }
  return row.v;
}

export async function modelVersion(pool: pg.Pool): Promise<number> {
  return Number(await one(pool, 'SELECT version::text AS v FROM model_version'));
}

/**
 * Builds a small model through the service itself: calendar 2025–2026, Product (Category ›
 * Product) × Location (Region › Site) with every combination, a Units measure, a Baseline-like
 * scenario and weekly values. `prefix` keeps codes unique so tests can share a database.
 */
export async function buildFixture(
  pool: pg.Pool,
  prefix: string,
  options: ModelServiceOptions = {},
): Promise<Fixture> {
  const svc = service(pool, options);
  const configured = await pool.query('SELECT 1 FROM time_configuration');
  if (configured.rows.length === 0) {
    await svc.updateTimeConfiguration(ACTOR, {
      type: 'gregorian_iso',
      weekStartDay: 1,
      horizonStartYear: 2025,
      horizonEndYear: 2026,
      closedThrough: '2025-06-30',
    });
  }
  const timeDimensionId = await one(
    pool,
    `SELECT id::text AS v FROM dimension WHERE kind = 'time'`,
  );

  const product = (
    await svc.createDimension(ACTOR, {
      code: `${prefix}PRODUCT`,
      name: `${prefix} Product`,
      levels: ['Category', 'Product'],
    })
  ).data;
  const location = (
    await svc.createDimension(ACTOR, {
      code: `${prefix}LOCATION`,
      name: `${prefix} Location`,
      levels: ['Region', 'Site'],
    })
  ).data;

  const categoryIds: string[] = [];
  const productLeaves: string[] = [];
  for (const [category, children] of [
    ['A', ['A1', 'A2']],
    ['B', ['B1']],
  ] as const) {
    const created = (
      await svc.createMember(ACTOR, product.id, {
        code: `${prefix}${category}`,
        name: `Category ${category}`,
      })
    ).data;
    categoryIds.push(created.id);
    for (const child of children) {
      productLeaves.push(
        (
          await svc.createMember(ACTOR, product.id, {
            code: `${prefix}${child}`,
            name: `Product ${child}`,
            parentId: created.id,
          })
        ).data.id,
      );
    }
  }
  const region = (
    await svc.createMember(ACTOR, location.id, { code: `${prefix}R1`, name: 'Region 1' })
  ).data;
  const locationLeaves: string[] = [];
  for (const site of ['S1', 'S2']) {
    locationLeaves.push(
      (
        await svc.createMember(ACTOR, location.id, {
          code: `${prefix}${site}`,
          name: `Site ${site}`,
          parentId: region.id,
        })
      ).data.id,
    );
  }

  const cube = (
    await svc.createCube(ACTOR, {
      code: `${prefix}DEMAND`,
      name: `${prefix} Demand`,
      dimensionIds: [product.id, location.id],
    })
  ).data;
  await svc.generateIntersections(ACTOR, cube.id, {
    selections: [categoryIds, [region.id]],
  });
  const units: MeasureDefinition = (
    await svc.createMeasure(ACTOR, {
      code: `${prefix}UNITS`,
      name: 'Units',
      cubeId: cube.id,
      aggregation: { default: 'sum' },
      editable: true,
      numberFormat: UNITS_FORMAT,
    })
  ).data;
  const scenario = (
    await svc.createScenario(ACTOR, { code: `${prefix}BASE`, name: `${prefix} Base` })
  ).data;

  const weeks = await pool.query<{ id: string }>(
    `SELECT m.id::text FROM member m JOIN dimension_level l ON l.id = m.level_id
      WHERE m.dimension_id = $1 AND l.depth = 3 ORDER BY m.sort_order LIMIT 6`,
    [timeDimensionId],
  );
  return {
    service: svc,
    timeDimensionId,
    productId: product.id,
    locationId: location.id,
    productLeaves,
    locationLeaves,
    categoryIds,
    productLevelIds: product.levels.map((level) => level.id),
    cubeId: cube.id,
    unitsId: units.id,
    scenarioId: scenario.id,
    weekIds: weeks.rows.map((row) => row.id),
  };
}

/** Writes `value` for every intersection of the cube in the given weeks, at the base grain. */
export async function seedValues(
  pool: pg.Pool,
  fixture: Fixture,
  value = 10,
  measureId = fixture.unitsId,
  scenarioId = fixture.scenarioId,
): Promise<number> {
  const result = await pool.query(
    `INSERT INTO planning_value (scenario_id, measure_id, intersection_id, period_id, value, version)
     SELECT $1, $2, i.id, w, $5, 1
       FROM intersection i CROSS JOIN unnest($4::bigint[]) AS w
      WHERE i.cube_id = $3`,
    [scenarioId, measureId, fixture.cubeId, fixture.weekIds, value],
  );
  await pool.query('UPDATE scenario_version SET version = 1 WHERE scenario_id = $1', [scenarioId]);
  return result.rowCount ?? 0;
}
