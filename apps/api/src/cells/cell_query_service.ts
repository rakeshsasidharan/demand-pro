import type { AggregatorRegistry } from '@demandpro/aggregation';
import type { CellMeta, CellQuery, CellQueryResult } from '@demandpro/domain';
import type pg from 'pg';
import type { LoadedCube } from '../cube';
import { describeEditability } from '../spread';
import { allowedLevelsOf, closedPrefix, tupleFor } from './cell_scope';
import type { CubeProvider } from './cube_provider';
import { CellRequestError } from './errors';
import {
  ModelContextCache,
  type QueryContext,
  type QueryMeasure,
  type QueryWorksheet,
} from './query_context';

export interface Versions {
  readonly model: number;
  readonly scenario: number;
}

/**
 * Answers `POST /cells/query` (tech spec §8.3): aggregated values for rows × measures × periods,
 * with the server's own verdict on editability. Each measure is read from its own cube; row
 * dimensions a measure is not defined over are flagged `nonDimensioned` (D15) and the value shown
 * is the one at the member tuple of the dimensions it has.
 */
export class CellQueryService {
  private readonly contexts: ModelContextCache;

  /**
   * `cubes` is shared with the edit service, so an edit committed on this instance is visible to
   * the next query at once. `registry` holds the custom aggregators the measures may name.
   */
  constructor(
    private readonly pool: pg.Pool,
    private readonly cubes: CubeProvider,
    private readonly registry?: AggregatorRegistry,
    contexts?: ModelContextCache,
  ) {
    this.contexts = contexts ?? new ModelContextCache(pool);
  }

  private async currentVersions(scenarioId: string): Promise<Versions | undefined> {
    const result = await this.pool.query<{ model: string; scenario: string | null }>(
      `SELECT (SELECT version::text FROM model_version WHERE id = 1) AS model,
              (SELECT version::text FROM scenario_version WHERE scenario_id = $1) AS scenario`,
      [scenarioId],
    );
    const row = result.rows[0];
    if (row === undefined || row.scenario === null) {
      return undefined;
    }
    return { model: Number(row.model), scenario: Number(row.scenario) };
  }

  async query(query: CellQuery): Promise<CellQueryResult> {
    if (!/^[1-9]\d{0,17}$/.test(query.scenarioId)) {
      throw new CellRequestError(404, 'not_found', `Scenario "${query.scenarioId}" does not exist`);
    }
    const versions = await this.currentVersions(query.scenarioId);
    if (versions === undefined) {
      throw new CellRequestError(404, 'not_found', `Scenario "${query.scenarioId}" does not exist`);
    }
    const context = await this.contexts.get(versions.model);
    const worksheet = context.worksheets.get(query.worksheetId);
    if (worksheet === undefined) {
      throw new CellRequestError(
        404,
        'not_found',
        `Worksheet "${query.worksheetId}" does not exist`,
      );
    }
    validateCellQuery(query, context, worksheet);

    const measures = query.measureIds.map((id) => context.measures.get(id) as QueryMeasure);
    const loadedByCube = new Map<string, LoadedCube>();
    for (const cubeId of new Set(measures.map((measure) => measure.cubeId))) {
      loadedByCube.set(
        cubeId,
        (await this.cubes.acquire({ cubeId, scenarioId: query.scenarioId })).loaded,
      );
    }
    return answerCellQuery(
      query,
      context,
      worksheet,
      measures,
      loadedByCube,
      versions,
      this.registry,
    );
  }
}

/** Computes the answer of a validated query from the cubes of the measures it names. */
export function answerCellQuery(
  query: CellQuery,
  context: QueryContext,
  worksheet: Pick<QueryWorksheet, 'rowDimensionIds'>,
  measures: readonly QueryMeasure[],
  loadedByCube: ReadonlyMap<string, LoadedCube>,
  versions: Versions,
  registry?: AggregatorRegistry,
): CellQueryResult {
  const first = loadedByCube.values().next().value as LoadedCube | undefined;
  if (first === undefined) {
    return {
      versions,
      values: query.rows.map(() => []),
      meta: query.rows.map(() => []),
      lockedPeriods: [],
      cellFlags: query.rows.map(() => []),
    };
  }

  const time = first.structure.time;
  const periods = query.periodIds.map((id) => {
    const index = time.idToIndex.get(id);
    if (index === undefined) {
      throw new CellRequestError(400, 'validation_error', `Unknown period "${id}"`);
    }
    return index;
  });
  const closedWeeks = closedPrefix(time, context.closedWeekIds);
  const lockedPeriods = query.periodIds.filter((_, i) => {
    const period = periods[i] as number;
    const lo = time.leafLo[period] as number;
    const hi = time.leafHi[period] as number;
    return hi > lo && hi <= closedWeeks;
  });

  const values: Array<Array<Array<number | null>>> = [];
  const meta: CellMeta[][] = [];
  const cellFlags: number[][][] = [];
  for (const row of query.rows) {
    const rowValues: Array<Array<number | null>> = [];
    const rowMeta: CellMeta[] = [];
    const rowFlags: number[][] = [];
    for (const measure of measures) {
      const loaded = loadedByCube.get(measure.cubeId) as LoadedCube;
      const tuple = tupleFor(loaded, row.members, query.slicers);
      rowValues.push(periods.map((p) => loaded.cube.cell(measure.id, tuple, p)));
      rowFlags.push(
        periods.map(
          (p) =>
            loaded.cube.overrideFlags(measure.id, tuple, p) |
            loaded.cube.holdFlags(measure.id, tuple, p),
        ),
      );
      const cubeDimensions = new Set(loaded.structure.dimensionIds);
      const nonDimensioned = worksheet.rowDimensionIds.filter((id) => !cubeDimensions.has(id));
      const editability = describeEditability(
        loaded.cube,
        { measure, tuple, allowedLevels: allowedLevelsOf(measure, context) },
        registry === undefined ? {} : { registry: registry },
      );
      rowMeta.push({
        editable: editability.editable,
        ...(editability.editable ? {} : { reason: editability.reason }),
        ...(nonDimensioned.length > 0 ? { nonDimensioned } : {}),
      });
    }
    values.push(rowValues);
    meta.push(rowMeta);
    cellFlags.push(rowFlags);
  }
  return { versions, values, meta, lockedPeriods, cellFlags };
}

export function validateCellQuery(
  query: CellQuery,
  context: QueryContext,
  worksheet: {
    rowDimensionIds: readonly string[];
    slicerDimensionIds: readonly string[];
    measureIds: readonly string[];
  },
): void {
  for (const id of query.measureIds) {
    if (!context.measures.has(id) || !worksheet.measureIds.includes(id)) {
      throw new CellRequestError(
        400,
        'validation_error',
        `Measure "${id}" is not part of worksheet "${query.worksheetId}"`,
      );
    }
  }
  for (const id of Object.keys(query.slicers)) {
    if (!worksheet.slicerDimensionIds.includes(id)) {
      throw new CellRequestError(
        400,
        'validation_error',
        `Dimension "${id}" is not a slicer of worksheet "${query.worksheetId}"`,
      );
    }
  }
  query.rows.forEach((row, index) => {
    for (const id of Object.keys(row.members)) {
      if (!worksheet.rowDimensionIds.includes(id)) {
        throw new CellRequestError(
          400,
          'validation_error',
          `rows[${index}]: dimension "${id}" is not a row dimension of worksheet "${query.worksheetId}"`,
        );
      }
    }
  });
}
