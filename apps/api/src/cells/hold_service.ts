import type { HoldRequest, HoldResult } from '@demandpro/domain';
import type pg from 'pg';
import type { CubeTarget, HoldChange, LoadedCube } from '../cube';
import { SPREAD_MAX_LEAF_CELLS } from '../spread';
import { SCENARIO_LOCK_SQL } from './cell_edit_service';
import { auditScope, closedPrefix, tupleFor, weekIds } from './cell_scope';
import type { CubeProvider } from './cube_provider';
import { writeAuditRows, type EditAuditRow } from './edit_persistence';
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

interface Evaluation {
  readonly results: Array<{ index: number; leafCount: number }>;
  readonly audit: EditAuditRow[];
  /** The final hold state of every leaf the request touched, last write wins. */
  readonly changes: ReadonlyMap<string, TouchedHold>;
}

interface TouchedHold {
  readonly cubeId: string;
  readonly loaded: LoadedCube;
  readonly change: HoldChange;
}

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
      const cubeIds = this.validate(request, context);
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

  /** Checks the request against the model and returns the ids of the cubes it touches. */
  private validate(request: HoldRequest, context: QueryContext): string[] {
    const worksheet = context.worksheets.get(request.worksheetId);
    if (worksheet === undefined) {
      throw new CellRequestError(
        404,
        'not_found',
        `Worksheet "${request.worksheetId}" does not exist`,
      );
    }
    const allowedDimensions = new Set([
      ...worksheet.rowDimensionIds,
      ...worksheet.slicerDimensionIds,
    ]);
    const cubeIds = new Set<string>();
    request.cells.forEach((cell, index) => {
      const measure = context.measures.get(cell.measureId);
      if (measure === undefined || !worksheet.measureIds.includes(cell.measureId)) {
        throw new CellRequestError(
          404,
          'not_found',
          `cells[${index}]: measure "${cell.measureId}" is not part of worksheet "${request.worksheetId}"`,
        );
      }
      if (!measure.editable) {
        throw new CellRequestError(
          400,
          'not_editable',
          `cells[${index}]: measure "${cell.measureId}" is read-only, so its cells cannot be held`,
        );
      }
      for (const dimensionId of Object.keys(cell.members)) {
        if (!allowedDimensions.has(dimensionId)) {
          throw new CellRequestError(
            400,
            'validation_error',
            `cells[${index}]: dimension "${dimensionId}" is neither a row dimension nor a slicer of worksheet "${request.worksheetId}"`,
          );
        }
      }
      cubeIds.add(measure.cubeId);
    });
    return [...cubeIds];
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

      const evaluation = this.evaluate(request, context, loaded);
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

  /**
   * Runs the request against the cubes in order, each cell seeing the ones before it. The cube
   * is changed while it runs and restored when it ends: the changes only become visible once
   * they are committed.
   */
  private evaluate(
    request: HoldRequest,
    context: QueryContext,
    loadedByCube: ReadonlyMap<string, LoadedCube>,
  ): Evaluation {
    const results: Evaluation['results'] = [];
    const audit: EditAuditRow[] = [];
    const changes = new Map<string, TouchedHold>();
    const undo: Array<{ loaded: LoadedCube; changes: HoldChange[] }> = [];
    const maxLeafCells = this.options.maxLeafCells ?? SPREAD_MAX_LEAF_CELLS;
    try {
      request.cells.forEach((cell, index) => {
        const measure = context.measures.get(cell.measureId);
        const loaded = loadedByCube.get(measure?.cubeId as string) as LoadedCube;
        const { cube, structure } = loaded;
        const tuple = tupleFor(loaded, cell.members, {});
        const period = structure.time.idToIndex.get(cell.periodId);
        const weekLo = period === undefined ? undefined : structure.time.leafLo[period];
        const weekHi = period === undefined ? undefined : structure.time.leafHi[period];
        if (weekLo === undefined || weekHi === undefined) {
          throw new CellRequestError(
            400,
            'validation_error',
            `cells[${index}]: unknown period "${cell.periodId}"`,
          );
        }
        const rows = cube.resolveScope(tuple);
        const scopeLeaves = rows.length * (weekHi - weekLo);
        if (scopeLeaves > maxLeafCells) {
          throw new CellRequestError(
            400,
            'scope_too_large',
            `cells[${index}]: this would touch ${scopeLeaves} cells; the limit is ${maxLeafCells}`,
          );
        }
        const closedWeeks = closedPrefix(structure.time, context.closedWeekIds);
        const firstOpen = Math.max(weekLo, closedWeeks);
        const open = rows.length * Math.max(weekHi - firstOpen, 0);
        const applied: HoldChange[] = [];
        let alreadyHeld = 0;
        for (const row of rows) {
          for (let week = firstOpen; week < weekHi; week += 1) {
            if (cube.isHeld(cell.measureId, row, week) === request.held) {
              alreadyHeld += request.held ? 1 : 0;
              continue;
            }
            applied.push({ measureId: cell.measureId, row, week, held: request.held });
          }
        }
        results.push({ index, leafCount: open });
        if (applied.length === 0) {
          return;
        }
        cube.applyHoldChanges(applied);
        undo.push({
          loaded,
          changes: applied.map((change) => ({ ...change, held: !change.held })),
        });
        for (const change of applied) {
          changes.set(`${measure?.cubeId}|${change.measureId}|${change.row}|${change.week}`, {
            cubeId: measure?.cubeId as string,
            loaded,
            change,
          });
        }
        audit.push({
          measureId: cell.measureId,
          scope: auditScope(loaded, tuple, cell.periodId),
          oldAggregate: null,
          newAggregate: null,
          method: request.held ? 'hold' : 'release',
          factor: null,
          leafCount: open,
          heldCount: alreadyHeld,
          reasonCode: null,
          note: null,
        });
      });
    } finally {
      for (let step = undo.length - 1; step >= 0; step -= 1) {
        const { loaded, changes: reverse } = undo[step] as (typeof undo)[number];
        loaded.cube.applyHoldChanges(reverse);
      }
    }
    return { results, audit, changes };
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
