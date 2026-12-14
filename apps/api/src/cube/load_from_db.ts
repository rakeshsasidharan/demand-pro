import type { AggregatorRegistry } from '@demandpro/aggregation';
import type { Aggregation, CompactMembers } from '@demandpro/domain';
import { buildDimensionIndex, type DimensionIndex } from '@demandpro/hierarchy';
import type pg from 'pg';
import { readHolds } from './holds';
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
  /** `scenario_version` the cube is at: where it was read, then wherever catch-up moved it. */
  readonly version: number;
  /** `model_version` the structure was read at. A change forces a reload (tech spec §6.4). */
  readonly modelVersion: number;
  /** The cube's measures with ids, rules normalised to ids. */
  readonly measures: readonly CubeMeasure[];
  /** Base values per measure id (NaN for null), as passed to the cube. */
  readonly values: ReadonlyMap<string, Float64Array>;
  /** Measure codes by id, for callers that map back to the model. */
  readonly measureCodes: ReadonlyMap<string, string>;
}

export interface CubeTarget {
  readonly cubeId: number | string;
  readonly scenarioId: number | string;
}

/** Everything about a cube × scenario except its values, read in one transaction. */
export interface CubeShape {
  readonly structure: CubeStructure;
  readonly measures: readonly CubeMeasure[];
  readonly measureCodes: ReadonlyMap<string, string>;
  readonly modelVersion: number;
  readonly scenarioVersion: number;
  /** The scenario's held leaf cells (D23) as of `scenarioVersion`, by measure id. */
  readonly holds: ReadonlyMap<string, ReadonlyArray<{ row: number; week: number }>>;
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

/** The week index (the dense leaf position) of every week member id of the time dimension. */
export function weekIndexByPeriod(structure: CubeStructure): Map<string, number> {
  const weekOfPeriod = new Map<string, number>();
  const { time } = structure;
  for (const [member, id] of time.ids.entries()) {
    if (time.isLeaf[member] === 1) {
      weekOfPeriod.set(id, time.leafLo[member] as number);
    }
  }
  return weekOfPeriod;
}

/** Runs `work` in a repeatable-read, read-only transaction, so every read sees one state. */
export async function inSnapshotTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Reads the structure, measures and versions of a cube × scenario (not the values). */
export async function readCubeShape(client: pg.PoolClient, target: CubeTarget): Promise<CubeShape> {
  const version = await client.query<{ version: string }>(
    'SELECT version FROM scenario_version WHERE scenario_id = $1',
    [target.scenarioId],
  );
  if (version.rows[0] === undefined) {
    throw new RangeError(`unknown scenario ${target.scenarioId}`);
  }
  const modelVersion = await client.query<{ version: string }>(
    'SELECT version FROM model_version WHERE id = 1',
  );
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

  const measureRows = await client.query<{
    id: string;
    code: string;
    aggregation: Aggregation;
    override: { baselineMeasureId: string } | null;
  }>(
    'SELECT id, code, aggregation, override FROM measure WHERE cube_id = $1 ORDER BY display_order, id',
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
    ...(row.override === null ? {} : { overrideOf: String(row.override.baselineMeasureId) }),
  }));
  const holds = await readHolds(
    client,
    target.scenarioId,
    structure,
    new Set(measures.map((measure) => measure.id)),
    weekIndexByPeriod(structure),
  );
  return {
    structure,
    measures,
    measureCodes: new Map(measureRows.rows.map((row) => [row.id, row.code])),
    modelVersion: Number(modelVersion.rows[0]?.version ?? 0),
    scenarioVersion: Number(version.rows[0].version),
    holds,
  };
}

/** Reads every non-null base value of a scenario into one `Float64Array` per measure. */
async function readBaseValues(
  client: pg.PoolClient,
  scenarioId: number | string,
  shape: CubeShape,
): Promise<Map<string, Float64Array>> {
  const { structure, measures } = shape;
  const values = new Map<string, Float64Array>();
  for (const measure of measures) {
    values.set(
      measure.id,
      new Float64Array(structure.rowCount * structure.weekCount).fill(Number.NaN),
    );
  }
  const weekOfPeriod = weekIndexByPeriod(structure);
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
      [scenarioId, page],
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
  return values;
}

function assemble(
  shape: CubeShape,
  values: ReadonlyMap<string, Float64Array>,
  version: number,
  options: ScenarioCubeOptions,
): LoadedCube {
  const cube = new ScenarioCube(shape.structure, shape.measures, values, options);
  cube.version = version;
  // Holds are read with the structure, so they are as of the database's scenario version, which
  // can be newer than a snapshot's values (catch-up then only replays the value rows).
  cube.replaceHolds(shape.holds);
  cube.holdsVersion = shape.scenarioVersion;
  return {
    cube,
    structure: shape.structure,
    // Follows the cube, which moves when it catches up or applies edits.
    get version(): number {
      return cube.version;
    },
    modelVersion: shape.modelVersion,
    measures: shape.measures,
    values,
    measureCodes: shape.measureCodes,
  };
}

/**
 * Builds the cube of one cube × scenario from PostgreSQL (tech spec §6.3, §6.4): the snapshot
 * writer uses it, and instances use it as the fallback when no usable snapshot exists.
 * Everything is read in one repeatable-read transaction, so structure, values and
 * `scenario_version` agree.
 */
export async function loadScenarioCube(
  pool: pg.Pool,
  target: CubeTarget,
  options: ScenarioCubeOptions & { readonly registry?: AggregatorRegistry } = {},
): Promise<LoadedCube> {
  return inSnapshotTransaction(pool, async (client) => {
    const shape = await readCubeShape(client, target);
    const values = await readBaseValues(client, target.scenarioId, shape);
    return assemble(shape, values, shape.scenarioVersion, options);
  });
}

/** Values of a decoded snapshot, as `loadScenarioCubeFromSnapshot` needs them. */
export interface SnapshotValues {
  readonly modelVersion: number;
  readonly scenarioVersion: number;
  readonly rowIds: readonly string[];
  readonly weekCount: number;
  readonly values: ReadonlyMap<string, Float64Array>;
}

/**
 * Builds a cube from a snapshot's values plus the structure read from PostgreSQL. Returns
 * undefined when the snapshot does not describe the database's current model (another model
 * version, other intersections, weeks or measures, or a newer scenario version than the
 * database has, as after a restore), so the caller falls back to `loadScenarioCube`. The
 * cube is at the snapshot's scenario version; the caller catches it up.
 */
export async function loadScenarioCubeFromSnapshot(
  pool: pg.Pool,
  target: CubeTarget,
  snapshot: SnapshotValues,
  options: ScenarioCubeOptions = {},
): Promise<LoadedCube | undefined> {
  const shape = await inSnapshotTransaction(pool, (client) => readCubeShape(client, target));
  const { structure, measures } = shape;
  const compatible =
    snapshot.modelVersion === shape.modelVersion &&
    snapshot.scenarioVersion <= shape.scenarioVersion &&
    snapshot.weekCount === structure.weekCount &&
    snapshot.rowIds.length === structure.rowCount &&
    snapshot.rowIds.every((id, row) => id === structure.rowIds[row]) &&
    measures.every((measure) => snapshot.values.has(measure.id)) &&
    snapshot.values.size === measures.length;
  if (!compatible) {
    return undefined;
  }
  return assemble(shape, snapshot.values, snapshot.scenarioVersion, options);
}
