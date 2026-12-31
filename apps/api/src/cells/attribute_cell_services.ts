import type { AggregatorRegistry } from '@demandpro/aggregation';
import type {
  AttributeCellEditRequest,
  AttributeCellQuery,
  AttributeCellQueryResult,
  AttributeHoldRequest,
  CellEditResult,
  HoldResult,
} from '@demandpro/domain';
import { randomUUID } from 'node:crypto';
import { queryAttributeCells, type AttributeScenarioCube } from '../attribute_cube';
import {
  deltaWriteFormat,
  encodeDelta,
  type CellDelta,
  type CellEdit,
  type CubeDelta,
  type DeltaSource,
  type HoldChange,
} from '../cube';
import type { Plan } from '../event_log/scenario_replica';
import {
  attributeCountEffects,
  attributeModelContext,
  evaluateAttributeEdits,
  evaluateAttributeHolds,
  loadedCubeOf,
  lockedWeekCountOf,
  periodWeeksOf,
  resolveWorksheetPath,
  rowDimensionIdsOf,
  validateAttributeEdits,
  validateAttributeHolds,
  worksheetMeasure,
  worksheetOf,
  type AttributeEditEvaluation,
  type AttributeHoldEvaluation,
} from './attribute_evaluation';
import { CellRequestError } from './errors';
import type { ReasonLookup } from './replica_cell_services';
import { attributeStateOf, type ScenarioAccess } from './scenario_registry';

/**
 * `POST /cells/query`, `PATCH /cells` and `POST /holds` on row paths (tech spec D28, §8.3 to
 * §8.5), on the scenario replica of a model in the attribute format. They follow the tree
 * services: a request is validated against the model it read, planned on the replica state, and
 * retried when the model changes in between.
 */

const SCENARIO_ID = /^[1-9]\d{0,17}$/;
/** How often a request is retried when the model changes between reading it and committing. */
const MAX_MODEL_ATTEMPTS = 3;

type Log = (event: string, fields: Record<string, unknown>) => void;

function checkScenarioId(scenarioId: string): void {
  if (!SCENARIO_ID.test(scenarioId)) {
    throw new CellRequestError(404, 'not_found', `Scenario "${scenarioId}" does not exist`);
  }
}

function modelChanged(): CellRequestError {
  return new CellRequestError(
    409,
    'model_changed',
    'The model changed while the request was being applied; reload the worksheet and try again',
  );
}

/** Answers `POST /cells/query` on row paths. */
export class AttributeCellQueryService {
  public constructor(
    private readonly scenarios: ScenarioAccess,
    private readonly registry?: AggregatorRegistry,
  ) {}

  public async query(query: AttributeCellQuery): Promise<AttributeCellQueryResult> {
    checkScenarioId(query.scenarioId);
    return this.scenarios.read(query.scenarioId, (view) => {
      const state = attributeStateOf(view.state);
      const context = attributeModelContext(state.document);
      const worksheet = worksheetOf(context, query.worksheetId);
      const measures = query.measureIds.map((id) => worksheetMeasure(context, worksheet, id, ''));
      const versions = { model: view.epoch, scenario: view.version };
      const first = measures[0];
      if (first === undefined) {
        return {
          versions,
          values: query.rows.map(() => []),
          meta: query.rows.map(() => []),
          lockedPeriods: [],
          cellFlags: query.rows.map(() => []),
        };
      }
      const cubes = new Map<string, AttributeScenarioCube>();
      for (const measure of measures) {
        const loaded = loadedCubeOf(state, measure);
        cubes.set(measure.cubeId, loaded.cube);
        query.rows.forEach((row, index) => {
          resolveWorksheetPath(loaded.cube, worksheet, row.path, `rows[${String(index)}]: `);
        });
      }
      const firstCube = loadedCubeOf(state, first);
      for (const periodId of query.periodIds) {
        periodWeeksOf(firstCube, periodId, '');
      }
      const answer = queryAttributeCells(
        {
          cubes,
          measures: context.measures,
          rowDimensionIds: rowDimensionIdsOf(worksheet),
          lockedWeekCount: lockedWeekCountOf(firstCube, context.closedWeekIds),
          ...(this.registry === undefined ? {} : { registry: this.registry }),
        },
        query,
      );
      return { versions, ...answer };
    });
  }
}

export interface AttributeCellEditOptions {
  readonly registry?: AggregatorRegistry;
  readonly maxLeafCells?: number;
  readonly log?: Log;
}

/** The delta of a batch, sealed in the format its change summaries need. */
function planOf<R>(delta: CellDelta, result: R): Plan<R> {
  return { payload: encodeDelta(delta), format: deltaWriteFormat(delta), result };
}

/** Applies `PATCH /cells` on row paths: one delta entry per batch, with change summaries (D30). */
export class AttributeCellEditService {
  public constructor(
    private readonly scenarios: ScenarioAccess,
    private readonly reasons: ReasonLookup,
    private readonly options: AttributeCellEditOptions = {},
  ) {}

  public async edit(request: AttributeCellEditRequest, user?: string): Promise<CellEditResult> {
    checkScenarioId(request.scenarioId);
    const commitId = randomUUID();
    for (let attempt = 1; ; attempt += 1) {
      const epoch = await this.scenarios.read(request.scenarioId, (view) => {
        const state = attributeStateOf(view.state);
        validateAttributeEdits(request, attributeModelContext(state.document), state);
        return view.epoch;
      });
      const reasons = await this.activeReasons(request);
      const outcome =
        request.dryRun === true
          ? await this.dryRun(request, epoch, reasons)
          : await this.commit(request, epoch, reasons, commitId, user);
      if (outcome !== 'model_changed') {
        return outcome;
      }
      this.options.log?.('cell_edit.model_changed', { scenarioId: request.scenarioId, attempt });
      if (attempt >= MAX_MODEL_ATTEMPTS) {
        throw modelChanged();
      }
    }
  }

  private async activeReasons(
    request: AttributeCellEditRequest,
  ): Promise<ReadonlyMap<string, boolean>> {
    const codes = [
      ...new Set(
        request.edits.flatMap((edit) => (edit.reasonCode === undefined ? [] : [edit.reasonCode])),
      ),
    ];
    return codes.length === 0 ? new Map() : this.reasons.activeByCode(codes);
  }

  private evaluate(
    request: AttributeCellEditRequest,
    state: Parameters<typeof attributeStateOf>[0],
    reasons: ReadonlyMap<string, boolean>,
  ): AttributeEditEvaluation {
    const attribute = attributeStateOf(state);
    return evaluateAttributeEdits(
      request,
      attributeModelContext(attribute.document),
      attribute,
      reasons,
      {
        ...(this.options.registry === undefined ? {} : { registry: this.options.registry }),
        ...(this.options.maxLeafCells === undefined
          ? {}
          : { maxLeafCells: this.options.maxLeafCells }),
      },
    );
  }

  private dryRun(
    request: AttributeCellEditRequest,
    epoch: number,
    reasons: ReadonlyMap<string, boolean>,
  ): Promise<CellEditResult | 'model_changed'> {
    return this.scenarios.read(request.scenarioId, (view) => {
      if (view.epoch !== epoch) {
        return 'model_changed';
      }
      const evaluation = this.evaluate(request, view.state, reasons);
      return {
        versions: { model: view.epoch, scenario: view.version },
        applied: evaluation.applied,
        rejected: evaluation.rejected,
      };
    });
  }

  private async commit(
    request: AttributeCellEditRequest,
    epoch: number,
    reasons: ReadonlyMap<string, boolean>,
    commitId: string,
    user: string | undefined,
  ): Promise<CellEditResult | 'model_changed'> {
    const source: DeltaSource = request.source ?? 'ui';
    const outcome = await this.scenarios.commit(request.scenarioId, {
      epoch,
      commitId,
      ...(user === undefined ? {} : { user }),
      plan: (state): Plan<AttributeEditEvaluation> => {
        const evaluation = this.evaluate(request, state, reasons);
        if (evaluation.changes.size === 0) {
          return { result: evaluation };
        }
        const byCube = new Map<string, CellEdit[]>();
        for (const change of evaluation.changes.values()) {
          const cells = byCube.get(change.cubeId) ?? [];
          cells.push({
            measureId: change.measureId,
            row: change.row,
            week: change.week,
            value: change.value,
          });
          byCube.set(change.cubeId, cells);
        }
        const cubes: CubeDelta[] = [...byCube].map(([cubeId, cells]) => ({
          cubeId,
          cells,
          holds: [],
        }));
        return planOf(
          {
            source,
            cubes,
            audit: evaluation.audit,
            effects: attributeCountEffects(attributeStateOf(state), evaluation.changes.values()),
            summaries: evaluation.summaries,
          },
          evaluation,
        );
      },
    });
    if (outcome.status === 'model_changed') {
      return 'model_changed';
    }
    const { result: evaluation } = outcome;
    this.options.log?.('cell_edit.committed', {
      scenarioId: request.scenarioId,
      edits: request.edits.length,
      applied: evaluation.applied.length,
      rejected: evaluation.rejected.length,
      cells: evaluation.changes.size,
      scenarioVersion: outcome.version,
      user,
    });
    return {
      versions: { model: epoch, scenario: outcome.version },
      applied: evaluation.applied,
      rejected: evaluation.rejected,
    };
  }
}

export interface AttributeHoldOptions {
  readonly maxLeafCells?: number;
  readonly log?: Log;
}

/** Applies `POST /holds` on row paths: holds are ordinary versioned changes (D23). */
export class AttributeHoldService {
  public constructor(
    private readonly scenarios: ScenarioAccess,
    private readonly options: AttributeHoldOptions = {},
  ) {}

  public async setHeld(request: AttributeHoldRequest, user?: string): Promise<HoldResult> {
    checkScenarioId(request.scenarioId);
    const commitId = randomUUID();
    for (let attempt = 1; ; attempt += 1) {
      const epoch = await this.scenarios.read(request.scenarioId, (view) => {
        const state = attributeStateOf(view.state);
        validateAttributeHolds(request, attributeModelContext(state.document), state);
        return view.epoch;
      });
      const outcome = await this.commit(request, epoch, commitId, user);
      if (outcome !== 'model_changed') {
        return outcome;
      }
      this.options.log?.('holds.model_changed', { scenarioId: request.scenarioId, attempt });
      if (attempt >= MAX_MODEL_ATTEMPTS) {
        throw modelChanged();
      }
    }
  }

  private async commit(
    request: AttributeHoldRequest,
    epoch: number,
    commitId: string,
    user: string | undefined,
  ): Promise<HoldResult | 'model_changed'> {
    const outcome = await this.scenarios.commit(request.scenarioId, {
      epoch,
      commitId,
      ...(user === undefined ? {} : { user }),
      plan: (state): Plan<AttributeHoldEvaluation> => {
        const attribute = attributeStateOf(state);
        const evaluation = evaluateAttributeHolds(
          request,
          attributeModelContext(attribute.document),
          attribute,
          this.options,
        );
        if (evaluation.audit.length === 0) {
          return { result: evaluation };
        }
        const byCube = new Map<string, HoldChange[]>();
        for (const touched of evaluation.changes.values()) {
          const holds = byCube.get(touched.cubeId) ?? [];
          holds.push(touched.change);
          byCube.set(touched.cubeId, holds);
        }
        const cubes: CubeDelta[] = [...byCube].map(([cubeId, holds]) => ({
          cubeId,
          cells: [],
          holds,
        }));
        return planOf({ source: 'ui', cubes, audit: evaluation.audit, effects: [] }, evaluation);
      },
    });
    if (outcome.status === 'model_changed') {
      return 'model_changed';
    }
    if (outcome.status === 'committed') {
      this.options.log?.('holds.committed', {
        scenarioId: request.scenarioId,
        held: request.held,
        cells: request.cells.length,
        leaves: outcome.result.changes.size,
        scenarioVersion: outcome.version,
        user,
      });
    }
    return {
      versions: { model: epoch, scenario: outcome.version },
      results: outcome.result.results,
    };
  }
}
