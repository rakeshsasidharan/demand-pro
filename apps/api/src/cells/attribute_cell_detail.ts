import type {
  AttributeCellDetail,
  AttributeCellDetailQuery,
  AttributeHistoryEntry,
  AttributeHistoryQuery,
  AttributeHistoryResult,
  CellChangeStamp,
} from '@demandpro/domain';
import {
  attributeModelContext,
  loadedCubeOf,
  periodWeeksOf,
  resolveWorksheetPath,
  worksheetMeasure,
  worksheetOf,
} from './attribute_evaluation';
import { CellRequestError } from './errors';
import { attributeStateOf, type ScenarioAccess } from './scenario_registry';

/** The history pages one lookup reads, newest first; a change older than that shows no stamp. */
const DETAIL_HISTORY_LIMIT = 50;
const SCENARIO_ID = /^[1-9]\d{0,17}$/;

/** The part of the history service the detail lookup reads. */
export interface DetailHistory {
  history(query: AttributeHistoryQuery): Promise<AttributeHistoryResult>;
}

function stampOf(entry: AttributeHistoryEntry, withReason: boolean): CellChangeStamp {
  return {
    user: entry.user,
    at: entry.at,
    ...(withReason ? { reasonName: entry.reasonName } : {}),
  };
}

/**
 * Answers `GET /cells/detail`: the counts of overridden and held leaves in a cell's scope and the
 * baseline come from the scenario replica, and who changed it, when and why from the cell's
 * history. Only a cell with a marker reads the history.
 */
export class AttributeCellDetailService {
  public constructor(
    private readonly scenarios: ScenarioAccess,
    private readonly history: DetailHistory,
  ) {}

  public async detail(query: AttributeCellDetailQuery): Promise<AttributeCellDetail> {
    if (!SCENARIO_ID.test(query.scenarioId)) {
      throw new CellRequestError(404, 'not_found', `Scenario "${query.scenarioId}" does not exist`);
    }
    const counts = await this.scenarios.read(query.scenarioId, (view) => {
      const state = attributeStateOf(view.state);
      const context = attributeModelContext(state.document);
      const worksheet = worksheetOf(context, query.worksheetId);
      const measure = worksheetMeasure(context, worksheet, query.measureId, '', 404);
      const loaded = loadedCubeOf(state, measure);
      const scope = resolveWorksheetPath(loaded.cube, worksheet, query.path, '');
      const [weekLo, weekHi] = periodWeeksOf(loaded, query.periodId, '');
      const { cube } = loaded;
      const overriddenCount = cube.overrideCount(query.measureId, scope, weekLo, weekHi);
      const baselineId = cube.baselineOf(query.measureId);
      return {
        leafCount: scope.rows.length * (weekHi - weekLo),
        overriddenCount,
        heldCount: cube.holdCount(query.measureId, scope, weekLo, weekHi),
        value: cube.cellOverWeeks(query.measureId, scope, weekLo, weekHi),
        ...(overriddenCount > 0 && baselineId !== undefined
          ? { baseline: cube.cellOverWeeks(baselineId, scope, weekLo, weekHi) }
          : {}),
      };
    });
    if (counts.overriddenCount === 0 && counts.heldCount === 0) {
      return counts;
    }
    const { entries } = await this.history.history({
      scenarioId: query.scenarioId,
      measureId: query.measureId,
      periodId: query.periodId,
      path: query.path,
      limit: DETAIL_HISTORY_LIMIT,
    });
    // Newest first: the first edit that is not a clear or a hold change left the override.
    const override =
      counts.overriddenCount === 0
        ? undefined
        : entries.find((entry) => !['clear', 'hold', 'release'].includes(entry.method));
    const hold =
      counts.heldCount === 0 ? undefined : entries.find((entry) => entry.method === 'hold');
    return {
      ...counts,
      ...(override === undefined ? {} : { override: stampOf(override, true) }),
      ...(hold === undefined ? {} : { hold: stampOf(hold, false) }),
    };
  }
}
