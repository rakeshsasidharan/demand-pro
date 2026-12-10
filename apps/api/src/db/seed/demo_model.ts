import { generateTimeMembers, type TimeMember } from '@demandpro/calendar';
import { eq } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import * as schema from '../schema';

/**
 * The demo model: Product (Category › Family › Product) × Location (Region › Country › Site),
 * a Demand cube with four measures, a Baseline scenario and a worksheet. It is example data
 * for local development and screenshots, deliberately separate from the schema migrations,
 * so it is never part of a deployed database unless someone runs `pnpm db:seed`.
 */

type Db = NodePgDatabase<typeof schema>;

interface TreeNode {
  readonly code: string;
  readonly name: string;
  readonly children?: readonly TreeNode[];
}

const PRODUCTS: readonly TreeNode[] = [
  {
    code: 'LAPTOPS',
    name: 'Laptops',
    children: [
      {
        code: 'ULTRABOOKS',
        name: 'Ultrabooks',
        children: [
          { code: 'UB-13', name: 'Ultrabook 13"' },
          { code: 'UB-15', name: 'Ultrabook 15"' },
        ],
      },
      {
        code: 'GAMING',
        name: 'Gaming laptops',
        children: [
          { code: 'GL-16', name: 'Gaming 16"' },
          { code: 'GL-18', name: 'Gaming 18"' },
        ],
      },
    ],
  },
  {
    code: 'DESKTOPS',
    name: 'Desktops',
    children: [
      {
        code: 'TOWERS',
        name: 'Towers',
        children: [
          { code: 'TW-MID', name: 'Tower mid' },
          { code: 'TW-PRO', name: 'Tower pro' },
        ],
      },
    ],
  },
  {
    code: 'ACCESSORIES',
    name: 'Accessories',
    children: [
      {
        code: 'INPUT',
        name: 'Input devices',
        children: [
          { code: 'KB-MECH', name: 'Mechanical keyboard' },
          { code: 'MS-WL', name: 'Wireless mouse' },
        ],
      },
    ],
  },
];

const LOCATIONS: readonly TreeNode[] = [
  {
    code: 'AMER',
    name: 'Americas',
    children: [
      {
        code: 'US',
        name: 'United States',
        children: [
          { code: 'US-EAST', name: 'US East DC' },
          { code: 'US-WEST', name: 'US West DC' },
        ],
      },
      { code: 'CA', name: 'Canada', children: [{ code: 'CA-TOR', name: 'Toronto DC' }] },
    ],
  },
  {
    code: 'EMEA',
    name: 'Europe, Middle East and Africa',
    children: [
      {
        code: 'DE',
        name: 'Germany',
        children: [
          { code: 'DE-FRA', name: 'Frankfurt DC' },
          { code: 'DE-HAM', name: 'Hamburg DC' },
        ],
      },
      { code: 'GB', name: 'United Kingdom', children: [{ code: 'GB-LON', name: 'London DC' }] },
    ],
  },
];

const UNITS_FORMAT = {
  decimals: 0,
  thousandsSeparator: true,
  negativeStyle: 'minus',
  nullDisplay: '—',
} as const;

export const DEMO_TIME_CONFIGURATION = {
  type: 'gregorian_iso',
  weekStartDay: 1,
  horizonStartYear: 2025,
  horizonEndYear: 2026,
  closedThrough: '2025-12-31',
} as const;

export interface DemoSeedSummary {
  /** False when the demo model was already there and nothing was written. */
  readonly seeded: boolean;
  readonly products: number;
  readonly locations: number;
  readonly weeks: number;
  readonly intersections: number;
  readonly values: number;
}

async function insertLevels(
  db: Db,
  dimensionId: number,
  names: readonly string[],
): Promise<number[]> {
  const rows = await db
    .insert(schema.dimensionLevel)
    .values(names.map((name, depth) => ({ dimensionId, name, depth })))
    .returning({ id: schema.dimensionLevel.id });
  return rows.map((row) => row.id);
}

async function insertRoot(db: Db, dimensionId: number): Promise<number> {
  const [root] = await db
    .insert(schema.member)
    .values({ dimensionId, code: 'ALL', name: 'All' })
    .returning({ id: schema.member.id });
  if (root === undefined) {
    throw new Error('could not create the root member');
  }
  return root.id;
}

/** Inserts a tree under `parentId`; returns the ids of its leaves in tree order. */
async function insertTree(
  db: Db,
  dimensionId: number,
  levelIds: readonly number[],
  parentId: number,
  nodes: readonly TreeNode[],
  depth = 0,
): Promise<number[]> {
  const leaves: number[] = [];
  let sortOrder = 1;
  for (const node of nodes) {
    const levelId = levelIds[depth];
    if (levelId === undefined) {
      throw new Error(`the tree is deeper than the ${levelIds.length} levels of the dimension`);
    }
    const [row] = await db
      .insert(schema.member)
      .values({
        dimensionId,
        code: node.code,
        name: node.name,
        parentId,
        levelId,
        sortOrder,
      })
      .returning({ id: schema.member.id });
    if (row === undefined) {
      throw new Error(`could not create member ${node.code}`);
    }
    sortOrder += 1;
    if (node.children === undefined || node.children.length === 0) {
      leaves.push(row.id);
    } else {
      leaves.push(
        ...(await insertTree(db, dimensionId, levelIds, row.id, node.children, depth + 1)),
      );
    }
  }
  return leaves;
}

async function insertTime(
  db: Db,
  dimensionId: number,
): Promise<{ weeks: Array<{ id: number; closed: boolean }>; firstYear: number; lastWeek: number }> {
  const members = generateTimeMembers(DEMO_TIME_CONFIGURATION);
  const levelIds = await insertLevels(db, dimensionId, ['Year', 'Quarter', 'Month', 'Week']);
  const rootId = await insertRoot(db, dimensionId);
  const ids = new Map<string, number>();
  const ordered: TimeMember[] = [...members].sort(
    (a, b) => a.levelIndex - b.levelIndex || a.sortOrder - b.sortOrder,
  );
  for (const period of ordered) {
    const levelId = levelIds[period.levelIndex];
    if (levelId === undefined) {
      throw new Error(`no level for ${period.id}`);
    }
    const parentId = period.parentId === undefined ? rootId : ids.get(period.parentId);
    if (parentId === undefined) {
      throw new Error(`parent of ${period.id} was not inserted`);
    }
    const [row] = await db
      .insert(schema.member)
      .values({
        dimensionId,
        code: period.code,
        name: period.name,
        parentId,
        levelId,
        sortOrder: period.sortOrder,
        startDate: period.startDate,
        endDate: period.endDate,
        status: period.status,
      })
      .returning({ id: schema.member.id });
    if (row === undefined) {
      throw new Error(`could not create period ${period.id}`);
    }
    ids.set(period.id, row.id);
  }
  const weeks = members
    .filter((period) => period.level === 'week')
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((period) => ({ id: ids.get(period.id) ?? 0, closed: period.status === 'closed' }));
  const first = weeks[0];
  const last = weeks[weeks.length - 1];
  if (first === undefined || last === undefined) {
    throw new Error('the calendar has no weeks');
  }
  return { weeks, firstYear: first.id, lastWeek: last.id };
}

/** Deterministic, plausible weekly units for the demo values. */
function demoUnits(intersection: number, week: number): number {
  const base = 40 + ((intersection * 37) % 160);
  const seasonal = 1 + 0.25 * Math.sin((2 * Math.PI * week) / 52 + intersection);
  return Math.max(0, Math.round(base * seasonal));
}

/**
 * Seeds the demo model into an already migrated database, in one transaction. Returns
 * `seeded: false` and writes nothing when the model is already there, so it is safe to re-run.
 */
export async function seedDemoModel(pool: pg.Pool): Promise<DemoSeedSummary> {
  const db = drizzle(pool, { schema });
  return db.transaction(async (tx) => {
    const existing = await tx
      .select({ id: schema.dimension.id })
      .from(schema.dimension)
      .where(eq(schema.dimension.code, 'PRODUCT'));
    if (existing.length > 0) {
      return { seeded: false, products: 0, locations: 0, weeks: 0, intersections: 0, values: 0 };
    }

    await tx.insert(schema.timeConfiguration).values({
      type: DEMO_TIME_CONFIGURATION.type,
      weekStartDay: DEMO_TIME_CONFIGURATION.weekStartDay,
      horizonStartYear: DEMO_TIME_CONFIGURATION.horizonStartYear,
      horizonEndYear: DEMO_TIME_CONFIGURATION.horizonEndYear,
      closedThrough: DEMO_TIME_CONFIGURATION.closedThrough,
    });

    const dimensions = await tx
      .insert(schema.dimension)
      .values([
        { code: 'TIME', name: 'Time', kind: 'time' },
        { code: 'PRODUCT', name: 'Product', kind: 'standard' },
        { code: 'LOCATION', name: 'Location', kind: 'standard' },
      ])
      .returning({ id: schema.dimension.id, code: schema.dimension.code });
    const dimensionId = (code: string): number => {
      const found = dimensions.find((dimension) => dimension.code === code);
      if (found === undefined) {
        throw new Error(`dimension ${code} was not created`);
      }
      return found.id;
    };

    const time = await insertTime(tx, dimensionId('TIME'));

    const productId = dimensionId('PRODUCT');
    const productLevels = await insertLevels(tx, productId, ['Category', 'Family', 'Product']);
    const productLeaves = await insertTree(
      tx,
      productId,
      productLevels,
      await insertRoot(tx, productId),
      PRODUCTS,
    );

    const locationId = dimensionId('LOCATION');
    const locationLevels = await insertLevels(tx, locationId, ['Region', 'Country', 'Site']);
    const locationLeaves = await insertTree(
      tx,
      locationId,
      locationLevels,
      await insertRoot(tx, locationId),
      LOCATIONS,
    );

    const [cube] = await tx
      .insert(schema.cube)
      .values({ code: 'DEMAND', name: 'Demand' })
      .returning({ id: schema.cube.id });
    if (cube === undefined) {
      throw new Error('could not create the Demand cube');
    }
    await tx.insert(schema.cubeDimension).values([
      { cubeId: cube.id, dimensionId: productId, position: 0 },
      { cubeId: cube.id, dimensionId: locationId, position: 1 },
    ]);

    // Not every product is planned at every site: skip every third combination.
    const combinations: number[][] = [];
    productLeaves.forEach((product, p) => {
      locationLeaves.forEach((location, l) => {
        if ((p + l) % 3 !== 0) {
          combinations.push([product, location]);
        }
      });
    });
    const intersections = await tx
      .insert(schema.intersection)
      .values(combinations.map((memberIds) => ({ cubeId: cube.id, memberIds })))
      .returning({ id: schema.intersection.id });

    const measures = await tx
      .insert(schema.measure)
      .values([
        {
          code: 'UNCONSTRAINED',
          name: 'Unconstrained',
          cubeId: cube.id,
          displayOrder: 1,
          aggregation: { default: 'sum' },
          editable: false,
          numberFormat: UNITS_FORMAT,
          validation: { min: 0 },
        },
        {
          code: 'P50',
          name: 'P50',
          cubeId: cube.id,
          displayOrder: 2,
          aggregation: { default: 'sum' },
          editable: false,
          numberFormat: UNITS_FORMAT,
          validation: { min: 0 },
        },
        {
          code: 'CONSENSUS',
          name: 'Consensus',
          cubeId: cube.id,
          displayOrder: 3,
          aggregation: { default: 'sum' },
          editable: true,
          numberFormat: UNITS_FORMAT,
          validation: { min: 0 },
        },
        {
          code: 'ACTUAL_ORDERS',
          name: 'Actual Orders',
          cubeId: cube.id,
          displayOrder: 4,
          aggregation: { default: 'sum' },
          editable: false,
          numberFormat: UNITS_FORMAT,
          validation: { min: 0 },
        },
      ])
      .returning({ id: schema.measure.id, code: schema.measure.code });
    const measureId = (code: string): number => {
      const found = measures.find((entry) => entry.code === code);
      if (found === undefined) {
        throw new Error(`measure ${code} was not created`);
      }
      return found.id;
    };

    const [baseline] = await tx
      .insert(schema.scenario)
      .values({ code: 'BASELINE', name: 'Baseline', isDefault: true })
      .returning({ id: schema.scenario.id });
    if (baseline === undefined) {
      throw new Error('could not create the Baseline scenario');
    }

    await tx.insert(schema.worksheet).values({
      name: 'Demand review',
      rowDimensionIds: [productId, locationId],
      slicerDimensionIds: [],
      measureIds: measures.map((entry) => entry.id),
      horizonStartPeriodId: time.firstYear,
      horizonEndPeriodId: time.lastWeek,
      defaultView: { rowDepths: { [productId]: 1, [locationId]: 1 }, timeDepth: 2 },
    });

    // Values at the base grain, written at scenario version 1.
    const rows: Array<typeof schema.planningValue.$inferInsert> = [];
    intersections.forEach((intersection, index) => {
      time.weeks.forEach((week, weekIndex) => {
        const units = demoUnits(index, weekIndex);
        const common = {
          scenarioId: baseline.id,
          intersectionId: intersection.id,
          periodId: week.id,
          version: 1,
          updatedBy: 'seed',
        };
        rows.push(
          { ...common, measureId: measureId('UNCONSTRAINED'), value: String(units) },
          { ...common, measureId: measureId('P50'), value: String(Math.round(units * 0.95)) },
          { ...common, measureId: measureId('CONSENSUS'), value: String(Math.round(units * 0.97)) },
          {
            ...common,
            measureId: measureId('ACTUAL_ORDERS'),
            // Open periods have no actuals yet: null, not zero.
            value: week.closed ? String(Math.round(units * 1.02)) : null,
          },
        );
      });
    });
    for (let start = 0; start < rows.length; start += 1000) {
      await tx.insert(schema.planningValue).values(rows.slice(start, start + 1000));
    }
    await tx
      .update(schema.scenarioVersion)
      .set({ version: 1 })
      .where(eq(schema.scenarioVersion.scenarioId, baseline.id));
    await tx.update(schema.modelVersion).set({ version: 1 }).where(eq(schema.modelVersion.id, 1));

    return {
      seeded: true,
      products: productLeaves.length,
      locations: locationLeaves.length,
      weeks: time.weeks.length,
      intersections: intersections.length,
      values: rows.length,
    };
  });
}
