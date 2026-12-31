import type {
  CellHistoryEntry,
  CellHistoryQuery,
  CellHistoryResult,
  CreateOverrideReason,
  OverrideReason,
  UpdateOverrideReason,
} from '@demandpro/domain';
import type { DimensionIndex } from '@demandpro/hierarchy';
import type { AuditItem, AuditStore } from '../event_log/audit_projection';
import { queryContextOf } from './document_context';
import { CellRequestError } from './errors';
import type { ReasonService } from './reason_store';
import { treeStateOf, type ScenarioAccess } from './scenario_registry';

/** Whether two members of one dimension share leaves: one is the other or an ancestor of it. */
export function overlaps(index: DimensionIndex, memberA: number, memberB: number): boolean {
  const loA = index.leafLo[memberA] as number;
  const hiA = index.leafHi[memberA] as number;
  const loB = index.leafLo[memberB] as number;
  const hiB = index.leafHi[memberB] as number;
  return loA < hiB && loB < hiA;
}

/** What the override routes need of their service, whichever store backs it. */
export interface OverridePort {
  listReasons(options: { activeOnly: boolean }): Promise<OverrideReason[]>;
  createReason(input: CreateOverrideReason): Promise<OverrideReason>;
  updateReason(id: string, input: UpdateOverrideReason): Promise<OverrideReason>;
  history(query: CellHistoryQuery): Promise<CellHistoryResult>;
}

/** Audit rows read per round trip while looking for the ones that overlap a cell. */
const HISTORY_PAGE = 500;
/** The most pages one history request reads, so a cell without history stays cheap. */
const HISTORY_MAX_PAGES = 40;

/**
 * Override reasons and the edit history of a cell (design §5.6, §12.2). Reasons live in the
 * reasons item and the history is read from the `AUDIT#` projection, which trails a commit by
 * about a second: an edit that was just acknowledged may not be listed yet.
 */
export class DocumentOverrideService implements OverridePort {
  public constructor(
    private readonly scenarios: ScenarioAccess,
    private readonly reasons: ReasonService,
    private readonly audit: AuditStore,
  ) {}

  public listReasons(options: { activeOnly: boolean }): Promise<OverrideReason[]> {
    return this.reasons.list(options);
  }

  public createReason(input: CreateOverrideReason): Promise<OverrideReason> {
    return this.reasons.create(input);
  }

  public updateReason(id: string, input: UpdateOverrideReason): Promise<OverrideReason> {
    return this.reasons.update(id, input);
  }

  /**
   * The audit rows of a measure whose scope overlaps the cell (every dimension and the period
   * share leaves with it), newest first, capped by `limit`.
   */
  public async history(query: CellHistoryQuery): Promise<CellHistoryResult> {
    if (!/^[1-9]\d{0,17}$/.test(query.scenarioId)) {
      throw new CellRequestError(404, 'not_found', `Scenario "${query.scenarioId}" does not exist`);
    }
    const target = await this.scenarios.read(query.scenarioId, (view) => {
      const state = treeStateOf(view.state);
      const context = queryContextOf(state.model);
      const measure = context.measures.get(query.measureId);
      if (measure === undefined) {
        throw new CellRequestError(404, 'not_found', `Measure "${query.measureId}" does not exist`);
      }
      const loaded = state.cubes.get(measure.cubeId);
      if (loaded === undefined) {
        throw new CellRequestError(404, 'not_found', `Cube "${measure.cubeId}" does not exist`);
      }
      return loaded.structure;
    });
    const structure = target;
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
    const names = await this.reasons.namesByCode();

    const entries: CellHistoryEntry[] = [];
    let startAfter: string | undefined;
    for (let page = 0; page < HISTORY_MAX_PAGES && entries.length < query.limit; page += 1) {
      const rows = await this.audit.queryAudit(query.scenarioId, query.measureId, {
        limit: HISTORY_PAGE,
        ...(startAfter === undefined ? {} : { startAfter }),
      });
      for (const item of rows.items) {
        if (!this.overlapsCell(item, structure, wanted, period)) {
          continue;
        }
        entries.push(toEntry(item, names));
        if (entries.length === query.limit) {
          break;
        }
      }
      if (rows.next === undefined) {
        break;
      }
      startAfter = rows.next;
    }
    return { entries };
  }

  private overlapsCell(
    item: AuditItem,
    structure: {
      readonly dimensionIds: readonly string[];
      readonly dimensions: readonly DimensionIndex[];
      readonly time: DimensionIndex;
    },
    wanted: readonly number[],
    period: number,
  ): boolean {
    const scope = item.row.scope as { members?: Record<string, string>; periodId?: string };
    const members = scope.members ?? {};
    const inside = structure.dimensionIds.every((dimensionId, d) => {
      const index = structure.dimensions[d] as DimensionIndex;
      const memberId = members[dimensionId];
      const member = memberId === undefined ? undefined : index.idToIndex.get(memberId);
      // A member that no longer exists cannot be placed: keep the row rather than hide it.
      return member === undefined || overlaps(index, member, wanted[d] as number);
    });
    const editPeriod =
      scope.periodId === undefined ? undefined : structure.time.idToIndex.get(scope.periodId);
    return inside && (editPeriod === undefined || overlaps(structure.time, editPeriod, period));
  }
}

function toEntry(item: AuditItem, names: ReadonlyMap<string, string>): CellHistoryEntry {
  const { row } = item;
  return {
    at: new Date(item.at).toISOString(),
    user: item.user,
    method: row.method as CellHistoryEntry['method'],
    oldAggregate: row.oldAggregate,
    newAggregate: row.newAggregate,
    leafCount: row.leafCount,
    reasonCode: row.reasonCode,
    reasonName: row.reasonCode === null ? null : (names.get(row.reasonCode) ?? null),
    note: row.note,
    scope: row.scope as Record<string, unknown>,
  };
}
