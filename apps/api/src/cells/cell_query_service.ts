import type { AggregatorRegistry } from '@demandpro/aggregation';
import type { CellMeta, CellQuery, CellQueryResult } from '@demandpro/domain';
import type { DimensionIndex } from '@demandpro/hierarchy';
import type pg from 'pg';
import type { LoadedCube } from '../cube';
import { describeEditability } from '../spread';
import { CellRequestError } from './errors';
import { CubeRegistry } from './cube_registry';
import { loadQueryContext, type QueryContext, type QueryMeasure } from './query_context';

interface Versions {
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
  private context: QueryContext | undefined;
  private contextLoading: Promise<QueryContext> | undefined;

  private readonly cubes: CubeRegistry;

  /** `registry` holds the custom aggregators the model's measures may name. */
  constructor(
    private readonly pool: pg.Pool,
    private readonly registry?: AggregatorRegistry,
  ) {
    this.cubes = new CubeRegistry(pool, registry);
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

  private async contextFor(modelVersion: number): Promise<QueryContext> {
    if (this.context?.modelVersion === modelVersion) {
      return this.context;
    }
    this.contextLoading ??= loadQueryContext(this.pool)
      .then((context) => {
        this.context = context;
        return context;
      })
      .finally(() => {
        this.contextLoading = undefined;
      });
    return this.contextLoading;
  }

  async query(query: CellQuery): Promise<CellQueryResult> {
    if (!/^[1-9]\d{0,17}$/.test(query.scenarioId)) {
      throw new CellRequestError(404, 'not_found', `Scenario "${query.scenarioId}" does not exist`);
    }
    const versions = await this.currentVersions(query.scenarioId);
    if (versions === undefined) {
      throw new CellRequestError(404, 'not_found', `Scenario "${query.scenarioId}" does not exist`);
    }
    const context = await this.contextFor(versions.model);
    const worksheet = context.worksheets.get(query.worksheetId);
    if (worksheet === undefined) {
      throw new CellRequestError(
        404,
        'not_found',
        `Worksheet "${query.worksheetId}" does not exist`,
      );
    }
    this.validateRequest(query, context, worksheet);

    const measures = query.measureIds.map((id) => context.measures.get(id) as QueryMeasure);
    const loadedByCube = new Map<string, LoadedCube>();
    for (const cubeId of new Set(measures.map((measure) => measure.cubeId))) {
      loadedByCube.set(cubeId, await this.cubes.get(cubeId, query.scenarioId, versions));
    }
    const first = loadedByCube.values().next().value as LoadedCube | undefined;
    if (first === undefined) {
      return {
        versions,
        values: query.rows.map(() => []),
        meta: query.rows.map(() => []),
        lockedPeriods: [],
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
    for (const row of query.rows) {
      const rowValues: Array<Array<number | null>> = [];
      const rowMeta: CellMeta[] = [];
      for (const measure of measures) {
        const loaded = loadedByCube.get(measure.cubeId) as LoadedCube;
        const tuple = tupleFor(loaded, row.members, query.slicers);
        rowValues.push(periods.map((p) => loaded.cube.cell(measure.id, tuple, p)));
        const cubeDimensions = new Set(loaded.structure.dimensionIds);
        const nonDimensioned = worksheet.rowDimensionIds.filter((id) => !cubeDimensions.has(id));
        const editability = describeEditability(
          loaded.cube,
          { measure, tuple, allowedLevels: allowedLevelsOf(measure, context) },
          this.registry === undefined ? {} : { registry: this.registry },
        );
        rowMeta.push({
          editable: editability.editable,
          ...(editability.editable ? {} : { reason: editability.reason }),
          ...(nonDimensioned.length > 0 ? { nonDimensioned } : {}),
        });
      }
      values.push(rowValues);
      meta.push(rowMeta);
    }
    return { versions, values, meta, lockedPeriods };
  }

  private validateRequest(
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
}

/** The number of leading weeks that are closed (D13: closed weeks always form a prefix). */
function closedPrefix(time: DimensionIndex, closedWeekIds: ReadonlySet<string>): number {
  const weekIdAt: string[] = [];
  for (let member = 0; member < time.size; member++) {
    if (time.isLeaf[member] === 1) {
      weekIdAt[time.leafLo[member] as number] = time.ids[member] as string;
    }
  }
  let count = 0;
  while (count < weekIdAt.length && closedWeekIds.has(weekIdAt[count] as string)) {
    count += 1;
  }
  return count;
}

/** One member index per cube dimension: the row member, else the slicer, else the root "All". */
function tupleFor(
  loaded: LoadedCube,
  rowMembers: Readonly<Record<string, string>>,
  slicers: Readonly<Record<string, string>>,
): number[] {
  return loaded.structure.dimensionIds.map((dimensionId, d) => {
    const index = loaded.structure.dimensions[d] as DimensionIndex;
    const memberId = rowMembers[dimensionId] ?? slicers[dimensionId];
    if (memberId === undefined) {
      return index.roots[0] as number;
    }
    const member = index.idToIndex.get(memberId);
    if (member === undefined) {
      throw new CellRequestError(
        400,
        'validation_error',
        `Member "${memberId}" does not belong to dimension "${dimensionId}"`,
      );
    }
    return member;
  });
}

/** `editableLevels` resolved from level ids to the level indexes the cube uses. */
function allowedLevelsOf(
  measure: QueryMeasure,
  context: QueryContext,
): Record<string, ReadonlySet<number>> | undefined {
  if (measure.editableLevels === undefined) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(measure.editableLevels).map(([dimensionId, levelIds]) => [
      dimensionId,
      new Set(
        levelIds
          .map((id) => context.levelIndexById.get(id))
          .filter((level): level is number => level !== undefined),
      ),
    ]),
  );
}
