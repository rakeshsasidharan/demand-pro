import type {
  CellHistoryEntry,
  CellHistoryQuery,
  CellHistoryResult,
  CreateOverrideReason,
  OverrideReason,
  UpdateOverrideReason,
} from '@demandpro/domain';
import type { DimensionIndex } from '@demandpro/hierarchy';
import type pg from 'pg';
import type { CubeProvider } from './cube_provider';
import type { OverridePort } from './document_override_service';
import { CellRequestError } from './errors';
import { ModelContextCache } from './query_context';

interface ReasonRow {
  id: string;
  code: string;
  name: string;
  active: boolean;
  sort_order: number;
}

interface HistoryRow {
  at: Date;
  user: string | null;
  method: CellHistoryEntry['method'];
  old_aggregate: string | null;
  new_aggregate: string | null;
  leaf_count: number;
  reason_code: string | null;
  reason_name: string | null;
  note: string | null;
  scope: { members?: Record<string, string>; periodId?: string };
}

const REASON_SELECT = 'SELECT id::text, code, name, active, sort_order FROM override_reason';
/** Audit rows read per round trip while looking for the ones that overlap a cell. */
const HISTORY_PAGE = 500;
/** The most pages one history request reads, so a cell without history stays cheap. */
const HISTORY_MAX_PAGES = 40;

function toReason(row: ReasonRow): OverrideReason {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    active: row.active,
    sortOrder: row.sort_order,
  };
}

/** Whether two members of one dimension share leaves: one is the other or an ancestor of it. */
export function overlaps(index: DimensionIndex, memberA: number, memberB: number): boolean {
  const loA = index.leafLo[memberA] as number;
  const hiA = index.leafHi[memberA] as number;
  const loB = index.leafLo[memberB] as number;
  const hiB = index.leafHi[memberB] as number;
  return loA < hiB && loB < hiA;
}

/**
 * Override reasons (D22) and the edit history of a cell (tech spec §8.5): the reason codes the
 * pickers and the admin page use, and the `edit_operation` rows whose scope overlaps a cell.
 */
export class OverrideService implements OverridePort {
  private readonly contexts: ModelContextCache;

  constructor(
    private readonly pool: pg.Pool,
    private readonly cubes: CubeProvider,
    contexts?: ModelContextCache,
  ) {
    this.contexts = contexts ?? new ModelContextCache(pool);
  }

  /** Reason codes in display order; the picker shows the active ones, the admin page all. */
  async listReasons(options: { activeOnly: boolean }): Promise<OverrideReason[]> {
    const result = await this.pool.query<ReasonRow>(
      `${REASON_SELECT} ${options.activeOnly ? 'WHERE active' : ''} ORDER BY sort_order, id`,
    );
    return result.rows.map(toReason);
  }

  async createReason(input: CreateOverrideReason): Promise<OverrideReason> {
    try {
      const result = await this.pool.query<ReasonRow>(
        `INSERT INTO override_reason (code, name, active, sort_order)
         VALUES ($1, $2, $3, COALESCE($4, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM override_reason)))
         RETURNING id::text, code, name, active, sort_order`,
        [input.code, input.name, input.active ?? true, input.sortOrder ?? null],
      );
      return toReason(result.rows[0] as ReasonRow);
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw new CellRequestError(
          409,
          'conflict',
          `The reason code "${input.code}" already exists`,
        );
      }
      throw error;
    }
  }

  async updateReason(id: string, input: UpdateOverrideReason): Promise<OverrideReason> {
    const result = await this.pool.query<ReasonRow>(
      `UPDATE override_reason
          SET name = COALESCE($2, name), active = COALESCE($3, active),
              sort_order = COALESCE($4, sort_order)
        WHERE id = $1
        RETURNING id::text, code, name, active, sort_order`,
      [id, input.name ?? null, input.active ?? null, input.sortOrder ?? null],
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new CellRequestError(404, 'not_found', `Override reason "${id}" does not exist`);
    }
    return toReason(row);
  }

  /**
   * The `edit_operation` rows of a measure whose scope overlaps the cell (every dimension and the
   * period share leaves with it), newest first, capped by `limit`.
   */
  async history(query: CellHistoryQuery): Promise<CellHistoryResult> {
    if (!/^[1-9]\d{0,17}$/.test(query.scenarioId)) {
      throw new CellRequestError(404, 'not_found', `Scenario "${query.scenarioId}" does not exist`);
    }
    const versions = await this.pool.query<{ model: string; scenario: string | null }>(
      `SELECT (SELECT version::text FROM model_version WHERE id = 1) AS model,
              (SELECT version::text FROM scenario_version WHERE scenario_id = $1) AS scenario`,
      [query.scenarioId],
    );
    const version = versions.rows[0];
    if (version === undefined || version.scenario === null) {
      throw new CellRequestError(404, 'not_found', `Scenario "${query.scenarioId}" does not exist`);
    }
    const context = await this.contexts.get(Number(version.model));
    const measure = context.measures.get(query.measureId);
    if (measure === undefined) {
      throw new CellRequestError(404, 'not_found', `Measure "${query.measureId}" does not exist`);
    }
    const { loaded } = await this.cubes.acquire({
      cubeId: measure.cubeId,
      scenarioId: query.scenarioId,
    });
    const { structure } = loaded;
    const period = structure.time.idToIndex.get(query.periodId);
    if (period === undefined) {
      throw new CellRequestError(400, 'validation_error', `Unknown period "${query.periodId}"`);
    }
    const wanted = structure.dimensionIds.map((dimensionId, d) => {
      const index = structure.dimensions[d] as DimensionIndex;
      const memberId = query.members[dimensionId];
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

    const entries: CellHistoryEntry[] = [];
    let cursor: { at: Date; id: string } | undefined;
    for (let page = 0; page < HISTORY_MAX_PAGES && entries.length < query.limit; page += 1) {
      const rows = await this.pool.query<HistoryRow & { id: string }>(
        `SELECT e.id::text, e.at, e."user", e.method, e.old_aggregate::text, e.new_aggregate::text,
                e.leaf_count, e.reason_code, r.name AS reason_name, e.note, e.scope
           FROM edit_operation e LEFT JOIN override_reason r ON r.code = e.reason_code
          WHERE e.scenario_id = $1 AND e.measure_id = $2
            AND ($3::timestamptz IS NULL OR (e.at, e.id) < ($3::timestamptz, $4::bigint))
          ORDER BY e.at DESC, e.id DESC
          LIMIT $5`,
        [query.scenarioId, query.measureId, cursor?.at ?? null, cursor?.id ?? '0', HISTORY_PAGE],
      );
      for (const row of rows.rows) {
        const members = row.scope.members ?? {};
        const inside = structure.dimensionIds.every((dimensionId, d) => {
          const index = structure.dimensions[d] as DimensionIndex;
          const memberId = members[dimensionId];
          const member = memberId === undefined ? undefined : index.idToIndex.get(memberId);
          // A member that no longer exists cannot be placed: keep the row rather than hide it.
          return member === undefined || overlaps(index, member, wanted[d] as number);
        });
        const editPeriod =
          row.scope.periodId === undefined
            ? undefined
            : structure.time.idToIndex.get(row.scope.periodId);
        if (inside && (editPeriod === undefined || overlaps(structure.time, editPeriod, period))) {
          entries.push({
            at: row.at.toISOString(),
            user: row.user,
            method: row.method,
            oldAggregate: row.old_aggregate === null ? null : Number(row.old_aggregate),
            newAggregate: row.new_aggregate === null ? null : Number(row.new_aggregate),
            leafCount: row.leaf_count,
            reasonCode: row.reason_code,
            reasonName: row.reason_name,
            note: row.note,
            scope: row.scope as Record<string, unknown>,
          });
          if (entries.length === query.limit) {
            break;
          }
        }
      }
      const last = rows.rows[rows.rows.length - 1];
      if (rows.rows.length < HISTORY_PAGE || last === undefined) {
        break;
      }
      cursor = { at: last.at, id: last.id };
    }
    return { entries };
  }
}
