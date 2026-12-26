import type { AggregatorRegistry } from '@demandpro/aggregation';
import type { CellEditRequest, CellEditResult } from '@demandpro/domain';
import type pg from 'pg';
import type { CellEdit, CubeTarget, LoadedCube } from '../cube';
import { weekIds } from './cell_scope';
import type { CubeProvider } from './cube_provider';
import {
  evaluateEdits,
  validateEditRequest,
  type Evaluation,
  type TouchedCell,
} from './edit_evaluation';
import { writeAuditRows, writePlanningValues, type PersistedCell } from './edit_persistence';
import { CellRequestError } from './errors';
import { ModelContextCache, type QueryContext } from './query_context';

export interface CellEditServiceOptions {
  /** Custom aggregators the measures may name. */
  readonly registry?: AggregatorRegistry;
  /** Shared with the query service so both read the model once per `model_version`. */
  readonly contexts?: ModelContextCache;
  /** Overrides the leaf-cell cap of one edit (`SPREAD_MAX_LEAF_CELLS`). */
  readonly maxLeafCells?: number;
  /** Receives one line per decision worth logging (batches committed, retries). */
  readonly log?: (event: string, fields: Record<string, unknown>) => void;
}

/** How often a batch is retried when the model changes between reading it and locking. */
const MAX_MODEL_ATTEMPTS = 3;

/** The advisory lock key of a scenario: one writer at a time across all instances (tech spec §6.4). */
export const SCENARIO_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('demandpro:scenario:' || $1::text, 0))`;

/**
 * Applies `PATCH /cells` (tech spec §8.4, §6.4, §7.2): ordered batches of edits at any level,
 * each atomic on its own. Valid edits are persisted together in one transaction and
 * rejected ones are reported individually.
 */
export class CellEditService {
  private readonly contexts: ModelContextCache;

  constructor(
    private readonly pool: pg.Pool,
    private readonly cubes: CubeProvider,
    private readonly options: CellEditServiceOptions = {},
  ) {
    this.contexts = options.contexts ?? new ModelContextCache(pool);
  }

  async edit(request: CellEditRequest, user?: string): Promise<CellEditResult> {
    if (!/^[1-9]\d{0,17}$/.test(request.scenarioId)) {
      throw new CellRequestError(
        404,
        'not_found',
        `Scenario "${request.scenarioId}" does not exist`,
      );
    }
    for (let attempt = 1; ; attempt += 1) {
      const versions = await this.currentVersions(request.scenarioId);
      const context = await this.contexts.get(versions.model);
      const cubeIds = validateEditRequest(request, context);
      const outcome =
        request.dryRun === true
          ? await this.dryRun(request, context, cubeIds, versions)
          : await this.commit(request, context, cubeIds, user);
      if (outcome !== 'model_changed') {
        return outcome;
      }
      this.options.log?.('cell_edit.model_changed', { scenarioId: request.scenarioId, attempt });
      if (attempt >= MAX_MODEL_ATTEMPTS) {
        throw new CellRequestError(
          409,
          'model_changed',
          'The model changed while the edit was being applied; reload the worksheet and try again',
        );
      }
    }
  }

  private async currentVersions(scenarioId: string): Promise<{ model: number; scenario: number }> {
    const result = await this.pool.query<{ model: string; scenario: string | null }>(
      `SELECT (SELECT version::text FROM model_version WHERE id = 1) AS model,
              (SELECT version::text FROM scenario_version WHERE scenario_id = $1) AS scenario`,
      [scenarioId],
    );
    const row = result.rows[0];
    if (row === undefined || row.scenario === null) {
      throw new CellRequestError(404, 'not_found', `Scenario "${scenarioId}" does not exist`);
    }
    return { model: Number(row.model), scenario: Number(row.scenario) };
  }

  /** Whether each reason code named by the batch is active; unknown codes are absent (D22). */
  private async loadReasons(request: CellEditRequest): Promise<ReadonlyMap<string, boolean>> {
    const codes = [
      ...new Set(
        request.edits.flatMap((edit) => (edit.reasonCode === undefined ? [] : [edit.reasonCode])),
      ),
    ];
    if (codes.length === 0) {
      return new Map();
    }
    const result = await this.pool.query<{ code: string; active: boolean }>(
      'SELECT code, active FROM override_reason WHERE code = ANY($1::text[])',
      [codes],
    );
    return new Map(result.rows.map((row) => [row.code, row.active]));
  }

  /** Reports what the batch would do, each edit seeing the ones before it, and writes nothing. */
  private async dryRun(
    request: CellEditRequest,
    context: QueryContext,
    cubeIds: readonly string[],
    versions: { model: number; scenario: number },
  ): Promise<CellEditResult> {
    const loaded = new Map<string, LoadedCube>();
    for (const cubeId of cubeIds) {
      loaded.set(
        cubeId,
        (await this.cubes.acquire({ cubeId, scenarioId: request.scenarioId })).loaded,
      );
    }
    const evaluation = evaluateEdits(
      request,
      context,
      loaded,
      await this.loadReasons(request),
      this.options,
    );
    return { versions, applied: evaluation.applied, rejected: evaluation.rejected };
  }

  /** One transaction: lock, catch up, evaluate, persist, audit, bump the version, commit. */
  private async commit(
    request: CellEditRequest,
    context: QueryContext,
    cubeIds: readonly string[],
    user: string | undefined,
  ): Promise<CellEditResult | 'model_changed'> {
    const reasons = await this.loadReasons(request);
    const client = await this.pool.connect();
    let committed: { evaluation: Evaluation; from: number; to: number } | undefined;
    let result: CellEditResult | 'model_changed';
    try {
      await client.query('BEGIN');
      await client.query(SCENARIO_LOCK_SQL, [request.scenarioId]);
      // A model change takes this row FOR UPDATE, so it waits for the batch (and the other way round).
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

      const evaluation = evaluateEdits(request, context, loaded, reasons, this.options);
      let to = from;
      if (evaluation.changes.size > 0) {
        to = from + 1;
        await writePlanningValues(
          client,
          { scenarioId: request.scenarioId, version: to, user },
          toPersistedCells(evaluation.changes),
        );
        await client.query('UPDATE scenario_version SET version = $2 WHERE scenario_id = $1', [
          request.scenarioId,
          to,
        ]);
      }
      await writeAuditRows(
        client,
        request.scenarioId,
        request.source ?? 'ui',
        user,
        evaluation.audit,
      );
      await client.query('COMMIT');
      committed = { evaluation, from, to };
      result = {
        versions: { model: context.modelVersion, scenario: to },
        applied: evaluation.applied,
        rejected: evaluation.rejected,
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    // Step 8: the local cube follows the commit. Other instances catch up on their next request.
    if (committed !== undefined && committed.to !== committed.from) {
      const byCube = new Map<string, CellEdit[]>();
      for (const touched of committed.evaluation.changes.values()) {
        const edits = byCube.get(touched.cubeId) ?? [];
        edits.push(touched.edit);
        byCube.set(touched.cubeId, edits);
      }
      for (const [cubeId, edits] of byCube) {
        await this.cubes.applyCommitted(
          { cubeId, scenarioId: request.scenarioId },
          edits,
          committed.from,
          committed.to,
        );
      }
    }
    if (committed !== undefined) {
      this.options.log?.('cell_edit.committed', {
        scenarioId: request.scenarioId,
        edits: request.edits.length,
        applied: committed.evaluation.applied.length,
        rejected: committed.evaluation.rejected.length,
        cells: committed.evaluation.changes.size,
        scenarioVersion: committed.to,
        user,
      });
    }
    return result;
  }
}

function toPersistedCells(changes: ReadonlyMap<string, TouchedCell>): PersistedCell[] {
  const cells: PersistedCell[] = [];
  for (const { loaded, edit } of changes.values()) {
    cells.push({
      measureId: edit.measureId,
      intersectionId: loaded.structure.rowIds[edit.row] as string,
      periodId: weekIds(loaded)[edit.week] as string,
      value: edit.value,
    });
  }
  return cells;
}
