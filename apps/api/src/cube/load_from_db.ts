import type { AggregatorRegistry } from '@demandpro/aggregation';
import type { Aggregation, CompactMembers } from '@demandpro/domain';
import { buildDimensionIndex, type DimensionIndex } from '@demandpro/hierarchy';
import type pg from 'pg';
import { ScenarioCube, type CubeMeasure, type ScenarioCubeOptions } from './scenario_cube';
import { buildCubeStructure, type CubeStructure } from './structure';

/** Intersections fetched per round trip when loading values, so memory stays bounded. */
const VALUE_PAGE_INTERSECTIONS = 5000;

interface MemberRow {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly parent_id: string | null;
  readonly depth: number | null;
  readonly sort_order: number;
  readonly is_leaf: boolean;
}

async function loadDimensionIndex(
  client: pg.PoolClient,
  dimensionId: string,
): Promise<DimensionIndex> {
  const result = await client.query<MemberRow>(
    `SELECT m.id, m.code, m.name, m.parent_id, l.depth, m.sort_order, m.is_leaf
       FROM member m LEFT JOIN dimension_level l ON l.id = m.level_id
      WHERE m.dimension_id = $1 ORDER BY m.id`,
    [dimensionId],
  );
  const indexOf = new Map(result.rows.map((row, index) => [row.id, index]));
  const members: CompactMembers = {
    ids: result.rows.map((row) => row.id),
    codes: result.rows.map((row) => row.code),
    names: result.rows.map((row) => row.name),
    parentIndex: result.rows.map((row) =>
      row.parent_id === null ? -1 : (indexOf.get(row.parent_id) ?? -1),
    ),
    // The system root sits above level 0.
    levelIndex: result.rows.map((row) => (row.depth === null ? 0 : row.depth + 1)),
    sortOrder: result.rows.map((row) => row.sort_order),
    isLeaf: result.rows.map((row) => row.is_leaf),
  };
  return buildDimensionIndex(members);
}

export interface LoadedCube {
  readonly cube: ScenarioCube;
  readonly structure: CubeStructure;
  /** `scenario_version` the cube was read at. */
  readonly version: number;
  /** The cube's measures with ids, rules normalised to ids. */
  readonly measures: readonly CubeMeasure[];
  /** Base values per measure id (NaN for null), as passed to the cube. */
  readonly values: ReadonlyMap<string, Float64Array>;
  /** Measure codes by id, for callers that map back to the model. */
  readonly measureCodes: ReadonlyMap<string, string>;
}

/** Aggregation rules may name dimensions and the weight measure by id or by code; the cube uses ids. */
export function normalizeAggregation(
  aggregation: Aggregation,
  dimensionIdByCode: ReadonlyMap<string, string>,
  measureIdByCode: ReadonlyMap<string, string>,
): Aggregation {
  const dimension = (value: string): string => dimensionIdByCode.get(value) ?? value;
  return {
    ...aggregation,
    ...(aggregation.overrides === undefined
      ? {}
      : {
          overrides: aggregation.overrides.map((override) => ({
            ...override,
            dimensionId: dimension(override.dimensionId),
          })),
        }),
    ...(aggregation.order === undefined ? {} : { order: aggregation.order.map(dimension) }),
    ...(aggregation.weightMeasureId === undefined
      ? {}
      : {
          weightMeasureId:
            measureIdByCode.get(aggregation.weightMeasureId) ?? aggregation.weightMeasureId,
        }),
  };
}

/**
 * Builds the cube of one cube × scenario from PostgreSQL (tech spec §6.3, §6.4): the snapshot
 * writer uses it, and instances use it as the fallback when no snapshot exists. Everything is
 * read in one repeatable-read transaction, so structure, values and `scenario_version` agree.
 */
export async function loadScenarioCube(
  pool: pg.Pool,
  target: { readonly cubeId: number | string; readonly scenarioId: number | string },
  options: ScenarioCubeOptions & { readonly registry?: AggregatorRegistry } = {},
): Promise<LoadedCube> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const version = await client.query<{ version: string }>(
      'SELECT version FROM scenario_version WHERE scenario_id = $1',
      [target.scenarioId],
    );
    if (version.rows[0] === undefined) {
      throw new RangeError(`unknown scenario ${target.scenarioId}`);
    }
    const dimensionRows = await client.query<{ id: string; code: string }>(
      `SELECT d.id, d.code FROM cube_dimension cd JOIN dimension d ON d.id = cd.dimension_id
        WHERE cd.cube_id = $1 ORDER BY cd.position`,
      [target.cubeId],
    );
    if (dimensionRows.rows.length === 0) {
      throw new RangeError(`unknown cube ${target.cubeId}`);
    }
    const timeRows = await client.query<{ id: string; code: string }>(
      `SELECT id, code FROM dimension WHERE kind = 'time'`,
    );
    const time = timeRows.rows[0];
    if (time === undefined) {
      throw new RangeError('the model has no time dimension');
    }
    const dimensions = await Promise.all(
      dimensionRows.rows.map((row) => loadDimensionIndex(client, row.id)),
    );
    const timeIndex = await loadDimensionIndex(client, time.id);

    const intersectionRows = await client.query<{ id: string; member_ids: string[] }>(
      'SELECT id, member_ids FROM intersection WHERE cube_id = $1',
      [target.cubeId],
    );
    const intersections = intersectionRows.rows.map((row) => ({
      id: row.id,
      positions: row.member_ids.map((memberId, d) => {
        const index = dimensions[d];
        const member = index?.idToIndex.get(String(memberId));
        const position = member === undefined ? undefined : index?.leafLo[member];
        if (position === undefined) {
          throw new RangeError(`intersection ${row.id} refers to an unknown member ${memberId}`);
        }
        return position;
      }),
    }));
    const structure = buildCubeStructure({
      cubeId: String(target.cubeId),
      dimensionIds: dimensionRows.rows.map((row) => row.id),
      timeDimensionId: time.id,
      dimensions,
      time: timeIndex,
      intersections,
    });

    const measureRows = await client.query<{ id: string; code: string; aggregation: Aggregation }>(
      'SELECT id, code, aggregation FROM measure WHERE cube_id = $1 ORDER BY display_order, id',
      [target.cubeId],
    );
    const dimensionIdByCode = new Map([
      ...dimensionRows.rows.map((row) => [row.code, row.id] as const),
      [time.code, time.id] as const,
    ]);
    const measureIdByCode = new Map(measureRows.rows.map((row) => [row.code, row.id] as const));
    const measures: CubeMeasure[] = measureRows.rows.map((row) => ({
      id: row.id,
      aggregation: normalizeAggregation(row.aggregation, dimensionIdByCode, measureIdByCode),
    }));

    const values = new Map<string, Float64Array>();
    for (const measure of measures) {
      values.set(
        measure.id,
        new Float64Array(structure.rowCount * structure.weekCount).fill(Number.NaN),
      );
    }
    const weekOfPeriod = new Map<string, number>();
    for (const [member, id] of timeIndex.ids.entries()) {
      if (timeIndex.isLeaf[member] === 1) {
        weekOfPeriod.set(id, timeIndex.leafLo[member] as number);
      }
    }
    const rowIds = structure.rowIds.map((id) => Number(id));
    for (let from = 0; from < rowIds.length; from += VALUE_PAGE_INTERSECTIONS) {
      const page = rowIds.slice(from, from + VALUE_PAGE_INTERSECTIONS);
      const result = await client.query<{
        measure_id: string;
        intersection_id: string;
        period_id: string;
        value: string;
      }>(
        `SELECT measure_id, intersection_id, period_id, value FROM planning_value
          WHERE scenario_id = $1 AND intersection_id = ANY($2::bigint[]) AND value IS NOT NULL`,
        [target.scenarioId, page],
      );
      for (const row of result.rows) {
        const column = values.get(row.measure_id);
        const rowIndex = structure.rowOf.get(row.intersection_id);
        const week = weekOfPeriod.get(row.period_id);
        if (column !== undefined && rowIndex !== undefined && week !== undefined) {
          column[rowIndex * structure.weekCount + week] = Number(row.value);
        }
      }
    }
    await client.query('COMMIT');
    const cube = new ScenarioCube(structure, measures, values, options);
    cube.version = Number(version.rows[0].version);
    return {
      cube,
      structure,
      version: cube.version,
      measures,
      values,
      measureCodes: new Map(measureRows.rows.map((row) => [row.id, row.code])),
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
