import type { HoldRequest, HoldResult } from '@demandpro/domain';
import type pg from 'pg';
import type { CubeTarget, HoldChange, LoadedCube } from '../cube';
import { SCENARIO_LOCK_SQL } from './cell_edit_service';
import { weekIds } from './cell_scope';
import type { CubeProvider } from './cube_provider';
import { writeAuditRows } from './edit_persistence';
import {
  evaluateHolds,
  validateHoldRequest,
  type Evaluation,
  type TouchedHold,
} from './hold_evaluation';
import { CellRequestError } from './errors';
import { ModelContextCache, type QueryContext } from './query_context';

export interface HoldServiceOptions {
  readonly contexts?: ModelContextCache;
  /** Overrides the leaf-cell cap of one cell (`SPREAD_MAX_LEAF_CELLS`). */
  readonly maxLeafCells?: number;
  readonly log?: (event: string, fields: Record<string, unknown>) => void;
}

/** How often a request is retried when the model changes between reading it and locking. */
const MAX_MODEL_ATTEMPTS = 3;
/** Hold rows written or deleted per statement. */
const WRITE_CHUNK = 20_000;

/**
 * Applies `POST /holds` (tech spec §8.5, D23): holds or releases every open leaf under each
 * requested cell. Closed weeks cannot be held. The cells are applied in order, each seeing the
 * ones before it, and everything commits in one transaction that bumps the scenario version.
 */
export class HoldService {
  private readonly contexts: ModelContextCache;

  constructor(
    private readonly pool: pg.Pool,
    private readonly cubes: CubeProvider,
    private readonly options: HoldServiceOptions = {},
  ) {
    this.contexts = options.contexts ?? new ModelContextCache(pool);
  }

  async setHeld(request: HoldRequest, user?: string): Promise<HoldResult> {
    if (!/^[1-9]\d{0,17}$/.test(request.scenarioId)) {
      throw new CellRequestError(
        404,
        'not_found',
        `Scenario "${request.scenarioId}" does not exist`,
      );
    }
    for (let attempt = 1; ; attempt += 1) {
      const versions = await this.pool.query<{ model: string; scenario: string | null }>(
        `SELECT (SELECT version::text FROM model_version WHERE id = 1) AS model,
                (SELECT version::text FROM scenario_version WHERE scenario_id = $1) AS scenario`,
        [request.scenarioId],
      );
      const row = versions.rows[0];
      if (row === undefined || row.scenario === null) {
        throw new CellRequestError(
          404,
          'not_found',
          `Scenario "${request.scenarioId}" does not exist`,
        );
      }
      const context = await this.contexts.get(Number(row.model));
      const cubeIds = validateHoldRequest(request, context);
      const outcome = await this.commit(request, context, cubeIds, user);
      if (outcome !== 'model_changed') {
        return outcome;
      }
      this.options.log?.('holds.model_changed', { scenarioId: request.scenarioId, attempt });
      if (attempt >= MAX_MODEL_ATTEMPTS) {
        throw new CellRequestError(
          409,
          'model_changed',
          'The model changed while the holds were being applied; reload the worksheet and try again',
        );
      }
    }
  }

  /** One transaction: lock, catch up, evaluate, persist, audit, bump the versions, commit. */
  private async commit(
    request: HoldRequest,
    context: QueryContext,
    cubeIds: readonly string[],
    user: string | undefined,
  ): Promise<HoldResult | 'model_changed'> {
    const client = await this.pool.connect();
    let committed: { evaluation: Evaluation; from: number; to: number } | undefined;
    let result: HoldResult;
    try {
      await client.query('BEGIN');
      await client.query(SCENARIO_LOCK_SQL, [request.scenarioId]);
      const model = await client.query<{ version: string }>(
        'SELECT version::text AS version FROM model_version WHERE id = 1 FOR SHARE',
      );
      if (Number(model.rows[0]?.version) !== context.modelVersion) {
        await client.query('ROLLBACK');
        return 'model_changed';
      }
      const locked = await client.query<{ version: string }>(
        'SELECT version::text AS version FROM scenario_version WHERE scenario_id = $1 FOR UPDATE',
        [request.scenarioId],
      );
      const lockedRow = locked.rows[0];
      if (lockedRow === undefined) {
        throw new CellRequestError(
          404,
          'not_found',
          `Scenario "${request.scenarioId}" does not exist`,
        );
      }
      const from = Number(lockedRow.version);
      const loaded = new Map<string, LoadedCube>();
      for (const cubeId of cubeIds) {
        const target: CubeTarget = { cubeId, scenarioId: request.scenarioId };
        loaded.set(cubeId, (await this.cubes.catchUpInTransaction(target, client)).loaded);
      }

      const evaluation = evaluateHolds(request, context, loaded, this.options);
      let to = from;
      if (evaluation.audit.length > 0) {
        to = from + 1;
        await writeHolds(client, request.scenarioId, user, evaluation.changes);
        await client.query(
          'UPDATE scenario_version SET version = $2, holds_version = $2 WHERE scenario_id = $1',
          [request.scenarioId, to],
        );
        await writeAuditRows(client, request.scenarioId, 'ui', user, evaluation.audit);
      }
      await client.query('COMMIT');
      committed = { evaluation, from, to };
      result = {
        versions: { model: context.modelVersion, scenario: to },
        results: evaluation.results,
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    // The local cube follows the commit. Other instances catch up on their next request.
    if (committed.to !== committed.from) {
      const byCube = new Map<string, HoldChange[]>();
      for (const touched of committed.evaluation.changes.values()) {
        const changes = byCube.get(touched.cubeId) ?? [];
        changes.push(touched.change);
        byCube.set(touched.cubeId, changes);
      }
      for (const cubeId of cubeIds) {
        await this.cubes.applyCommitted(
          { cubeId, scenarioId: request.scenarioId },
          [],
          committed.from,
          committed.to,
          byCube.get(cubeId) ?? [],
        );
      }
      this.options.log?.('holds.committed', {
        scenarioId: request.scenarioId,
        held: request.held,
        cells: request.cells.length,
        leaves: committed.evaluation.changes.size,
        scenarioVersion: committed.to,
        user,
      });
    }
    return result;
  }
}

/** Inserts the held cells and deletes the released ones, in chunks. */
async function writeHolds(
  client: pg.PoolClient,
  scenarioId: string,
  user: string | undefined,
  changes: ReadonlyMap<string, TouchedHold>,
): Promise<void> {
  const held: Array<[string, string, string]> = [];
  const released: Array<[string, string, string]> = [];
  for (const { loaded, change } of changes.values()) {
    const entry: [string, string, string] = [
      change.measureId,
      loaded.structure.rowIds[change.row] as string,
      weekIds(loaded)[change.week] as string,
    ];
    (change.held ? held : released).push(entry);
  }
  for (let from = 0; from < held.length; from += WRITE_CHUNK) {
    const chunk = held.slice(from, from + WRITE_CHUNK);
    await client.query(
      `INSERT INTO cell_hold (scenario_id, measure_id, intersection_id, period_id, held_by)
       SELECT $1, t.measure_id, t.intersection_id, t.period_id, $5
         FROM unnest($2::bigint[], $3::bigint[], $4::bigint[])
              AS t(measure_id, intersection_id, period_id)
       ON CONFLICT DO NOTHING`,
      [
        scenarioId,
        chunk.map((entry) => entry[0]),
        chunk.map((entry) => entry[1]),
        chunk.map((entry) => entry[2]),
        user ?? null,
      ],
    );
  }
  for (let from = 0; from < released.length; from += WRITE_CHUNK) {
    const chunk = released.slice(from, from + WRITE_CHUNK);
    await client.query(
      `DELETE FROM cell_hold h
        USING unnest($2::bigint[], $3::bigint[], $4::bigint[])
              AS t(measure_id, intersection_id, period_id)
        WHERE h.scenario_id = $1 AND h.measure_id = t.measure_id
          AND h.intersection_id = t.intersection_id AND h.period_id = t.period_id`,
      [
        scenarioId,
        chunk.map((entry) => entry[0]),
        chunk.map((entry) => entry[1]),
        chunk.map((entry) => entry[2]),
      ],
    );
  }
}
