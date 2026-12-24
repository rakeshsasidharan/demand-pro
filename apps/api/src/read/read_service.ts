import {
  encodeIntersections,
  encodeMembers,
  type Dimension,
  type IntersectionsResponse,
  type MembersResponse,
  type ModelResponse,
  type ReadCube,
  type Versions,
  type Worksheet,
  type WorksheetsResponse,
} from '@demandpro/domain';
import { buildDimensionIndex, type DimensionIndex } from '@demandpro/hierarchy';
import type pg from 'pg';
import { NotFoundError } from '../model/errors';
import { loadCube } from '../model/cubes';
import { loadDimension } from '../model/dimensions';
import { loadCubeMeasures } from '../model/measures';
import { loadScenario } from '../model/scenarios';
import { loadTimeConfiguration } from '../model/time_configuration';
import type { Tx } from '../model/transaction';
import { loadWorksheet } from '../model/worksheets';

interface MemberRow {
  id: string;
  code: string;
  name: string;
  parent_id: string | null;
  depth: number | null;
  sort_order: number;
  is_leaf: boolean;
  attributes: Record<string, string | number | boolean | null> | null;
  start_date: string | null;
  end_date: string | null;
  status: string | null;
}

/**
 * What the read routes call. `atVersion` is the model version the route just read for its ETag:
 * a service over the model document serves that version without reading the head again, and
 * the PostgreSQL service reads its own snapshot.
 */
export interface ReadModelService {
  /** The current model version: a cheap read used to answer conditional requests. */
  currentModelVersion(): Promise<number>;
  getModel(atVersion?: number): Promise<ModelResponse>;
  getMembers(dimensionId: string, atVersion?: number): Promise<MembersResponse>;
  getIntersections(cubeId: string, atVersion?: number): Promise<IntersectionsResponse>;
  listWorksheets(
    atVersion?: number,
  ): Promise<{ modelVersion: number; worksheets: WorksheetsResponse }>;
  getWorksheet(
    id: string,
    atVersion?: number,
  ): Promise<{ modelVersion: number; worksheet: Worksheet }>;
  /** `{ model, scenario }` versions, for staleness checks. */
  getVersions(scenarioId: string): Promise<Versions>;
}

/**
 * Reads the planning model for the read endpoints (tech spec §8.1). Each method reads inside one
 * repeatable-read transaction, so a response never mixes two model versions, and reports the
 * `model_version` it was read at.
 */
export class ReadService implements ReadModelService {
  constructor(private readonly pool: pg.Pool) {}

  /** The current `model_version`: a cheap read used to answer conditional requests. */
  async currentModelVersion(): Promise<number> {
    const result = await this.pool.query<{ version: string }>(
      'SELECT version::text AS version FROM model_version WHERE id = 1',
    );
    return Number(result.rows[0]?.version ?? '0');
  }

  private async snapshot<T>(work: (tx: Tx, modelVersion: number) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const version = await client.query<{ version: string }>(
        'SELECT version::text AS version FROM model_version WHERE id = 1',
      );
      const result = await work(client, Number(version.rows[0]?.version ?? '0'));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  getModel(): Promise<ModelResponse> {
    return this.snapshot(async (tx, modelVersion) => {
      const dimensionIds = await tx.query<{ id: string }>(
        'SELECT id::text FROM dimension ORDER BY kind = $1 DESC, id',
        ['time'],
      );
      const dimensions: Dimension[] = [];
      for (const { id } of dimensionIds.rows) {
        dimensions.push(await loadDimension(tx, id));
      }
      const cubeIds = await tx.query<{ id: string }>('SELECT id::text FROM cube ORDER BY id');
      const cubes: ReadCube[] = [];
      const measures: ModelResponse['measures'] = [];
      for (const { id } of cubeIds.rows) {
        cubes.push(await loadCube(tx, id));
        measures.push(...(await loadCubeMeasures(tx, id)));
      }
      const scenarioIds = await tx.query<{ id: string }>(
        'SELECT id::text FROM scenario ORDER BY id',
      );
      const scenarios: ModelResponse['scenarios'] = [];
      for (const { id } of scenarioIds.rows) {
        scenarios.push(await loadScenario(tx, id));
      }
      return {
        modelVersion,
        dimensions,
        cubes,
        measures,
        timeConfiguration: (await loadTimeConfiguration(tx)) ?? null,
        scenarios,
      };
    });
  }

  getMembers(dimensionId: string): Promise<MembersResponse> {
    return this.snapshot(async (tx, modelVersion) => ({
      modelVersion,
      dimensionId,
      members: await readMembers(tx, dimensionId),
    }));
  }

  getIntersections(cubeId: string): Promise<IntersectionsResponse> {
    return this.snapshot(async (tx, modelVersion) => {
      const cube = await loadCube(tx, cubeId);
      const indexes: DimensionIndex[] = [];
      for (const dimensionId of cube.dimensionIds) {
        indexes.push(buildDimensionIndex(await readMembers(tx, dimensionId)));
      }
      const rows = await tx.query<{ member_ids: string[] }>(
        'SELECT member_ids FROM intersection WHERE cube_id = $1 ORDER BY id',
        [cubeId],
      );
      const stride = cube.dimensionIds.length;
      const positions = new Int32Array(rows.rows.length * stride);
      rows.rows.forEach((row, rowIndex) => {
        for (let d = 0; d < stride; d++) {
          const index = indexes[d];
          const member = index?.idToIndex.get(String(row.member_ids[d]));
          const position = member === undefined ? undefined : index?.leafLo[member];
          if (position === undefined) {
            throw new RangeError(
              `cube ${cubeId} has an intersection that refers to an unknown member`,
            );
          }
          positions[rowIndex * stride + d] = position;
        }
      });
      return {
        modelVersion,
        cubeId,
        dimensionIds: cube.dimensionIds,
        intersections: encodeIntersections(positions, stride),
      };
    });
  }

  listWorksheets(): Promise<{ modelVersion: number; worksheets: WorksheetsResponse }> {
    return this.snapshot(async (tx, modelVersion) => {
      const ids = await tx.query<{ id: string }>('SELECT id::text FROM worksheet ORDER BY id');
      const worksheets: Worksheet[] = [];
      for (const { id } of ids.rows) {
        worksheets.push(await loadWorksheet(tx, id));
      }
      return { modelVersion, worksheets };
    });
  }

  getWorksheet(id: string): Promise<{ modelVersion: number; worksheet: Worksheet }> {
    return this.snapshot(async (tx, modelVersion) => ({
      modelVersion,
      worksheet: await loadWorksheet(tx, id),
    }));
  }

  /** `{ model, scenario }` versions, for staleness checks. */
  async getVersions(scenarioId: string): Promise<Versions> {
    return this.snapshot(async (tx, model) => {
      const result = await tx.query<{ version: string }>(
        'SELECT version::text AS version FROM scenario_version WHERE scenario_id = $1',
        [scenarioId],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new NotFoundError('Scenario', scenarioId);
      }
      return { model, scenario: Number(row.version) };
    });
  }
}

async function readMembers(tx: Tx, dimensionId: string): Promise<MembersResponse['members']> {
  const dimension = await tx.query<{ kind: string }>('SELECT kind FROM dimension WHERE id = $1', [
    dimensionId,
  ]);
  if (dimension.rows[0] === undefined) {
    throw new NotFoundError('Dimension', dimensionId);
  }
  const isTime = dimension.rows[0].kind === 'time';
  const result = await tx.query<MemberRow>(
    `SELECT m.id::text, m.code, m.name, m.parent_id::text, l.depth, m.sort_order, m.is_leaf,
            m.attributes, m.start_date::text, m.end_date::text, m.status
       FROM member m LEFT JOIN dimension_level l ON l.id = m.level_id
      WHERE m.dimension_id = $1 ORDER BY m.id`,
    [dimensionId],
  );
  return encodeMembers(
    result.rows.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      parentId: row.parent_id ?? undefined,
      // The system root sits above level 0.
      levelIndex: row.depth === null ? 0 : row.depth + 1,
      sortOrder: row.sort_order,
      isLeaf: row.is_leaf,
      attributes: {
        ...(row.attributes ?? {}),
        ...(isTime ? { startDate: row.start_date, endDate: row.end_date, status: row.status } : {}),
      },
    })),
  );
}
