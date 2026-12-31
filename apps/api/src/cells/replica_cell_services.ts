import type { AggregatorRegistry } from '@demandpro/aggregation';
import type {
  CellEditRequest,
  CellEditResult,
  CellQuery,
  CellQueryResult,
  HoldRequest,
  HoldResult,
} from '@demandpro/domain';
import { randomUUID } from 'node:crypto';
import { encodeDelta, type CellDelta, type CubeDelta, type DeltaSource } from '../cube';
import type { CellEdit, HoldChange, LoadedCube } from '../cube';
import { countEffects, type CellChange, type CountEffect } from '../event_log/value_counts';
import type { Plan } from '../event_log/scenario_replica';
import type { ScenarioCubes } from '../cube';
import { answerCellQuery, validateCellQuery } from './cell_query_service';
import { queryContextOf as documentContext } from './document_context';
import { evaluateEdits, validateEditRequest, type Evaluation } from './edit_evaluation';
import { CellRequestError } from './errors';
import {
  evaluateHolds,
  validateHoldRequest,
  type Evaluation as HoldEvaluation,
} from './hold_evaluation';
import type { QueryMeasure } from './query_context';
import { treeStateOf, type ScenarioAccess, type ScenarioView } from './scenario_registry';

const SCENARIO_ID = /^[1-9]\d{0,17}$/;
/** How often a request is retried when the model changes between reading it and committing. */
const MAX_MODEL_ATTEMPTS = 3;

type Log = (event: string, fields: Record<string, unknown>) => void;

function checkScenarioId(scenarioId: string): void {
  if (!SCENARIO_ID.test(scenarioId)) {
    throw new CellRequestError(404, 'not_found', `Scenario "${scenarioId}" does not exist`);
  }
}

/** The cubes of `cubeIds` in a view, the way the evaluation functions take them. */
function cubesOf(view: ScenarioView, cubeIds: readonly string[]): Map<string, LoadedCube> {
  const cubes = new Map<string, LoadedCube>();
  for (const cubeId of cubeIds) {
    const loaded = treeStateOf(view.state).cubes.get(cubeId);
    if (loaded === undefined) {
      throw new CellRequestError(404, 'not_found', `Cube "${cubeId}" does not exist`);
    }
    cubes.set(cubeId, loaded);
  }
  return cubes;
}

function modelChanged(): CellRequestError {
  return new CellRequestError(
    409,
    'model_changed',
    'The model changed while the request was being applied; reload the worksheet and try again',
  );
}

/** Answers `POST /cells/query` on the scenario replica (design §5.1). */
export class ReplicaCellQueryService {
  public constructor(
    private readonly scenarios: ScenarioAccess,
    private readonly registry?: AggregatorRegistry,
  ) {}

  public async query(query: CellQuery): Promise<CellQueryResult> {
    checkScenarioId(query.scenarioId);
    return this.scenarios.read(query.scenarioId, (view) => {
      const context = documentContext(treeStateOf(view.state).model);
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
      const cubes = cubesOf(view, [...new Set(measures.map((measure) => measure.cubeId))]);
      return answerCellQuery(
        query,
        context,
        worksheet,
        measures,
        cubes,
        { model: view.epoch, scenario: view.version },
        this.registry,
      );
    });
  }
}

/** Whether each override reason code is active; unknown codes are absent (D22). */
export interface ReasonLookup {
  activeByCode(codes: readonly string[]): Promise<ReadonlyMap<string, boolean>>;
}

export interface ReplicaCellEditOptions {
  readonly registry?: AggregatorRegistry;
  readonly maxLeafCells?: number;
  readonly log?: Log;
}

/**
 * What a delta does to the value counts (design §14.3): a cell that gains a value counts +1, one
 * that loses it -1, one that changes from a value to a value nothing. Read against the state the
 * delta is planned on, which is the state it will be applied to.
 */
function effectsOf(state: ScenarioCubes, cubes: readonly CubeDelta[]): CountEffect[] {
  const changes: CellChange[] = [];
  for (const section of cubes) {
    const loaded = state.cubes.get(section.cubeId);
    if (loaded === undefined) {
      continue;
    }
    for (const cell of section.cells) {
      changes.push({
        measureId: cell.measureId,
        intersectionId: loaded.structure.rowIds[cell.row] as string,
        before: loaded.cube.baseValue(cell.measureId, cell.row, cell.week),
        after: cell.value,
      });
    }
  }
  return countEffects(changes);
}

function auditOf(evaluation: Evaluation | HoldEvaluation): CellDelta['audit'] {
  return evaluation.audit;
}

/** Applies `PATCH /cells` on the scenario replica: one delta entry per batch (design §5.2). */
export class ReplicaCellEditService {
  public constructor(
    private readonly scenarios: ScenarioAccess,
    private readonly reasons: ReasonLookup,
    private readonly options: ReplicaCellEditOptions = {},
  ) {}

  public async edit(request: CellEditRequest, user?: string): Promise<CellEditResult> {
    checkScenarioId(request.scenarioId);
    const commitId = randomUUID();
    for (let attempt = 1; ; attempt += 1) {
      const { epoch, context } = await this.scenarios.read(request.scenarioId, (view) => ({
        epoch: view.epoch,
        context: documentContext(treeStateOf(view.state).model),
      }));
      const cubeIds = validateEditRequest(request, context);
      const reasons = await this.activeReasons(request);
      const outcome =
        request.dryRun === true
          ? await this.dryRun(request, epoch, cubeIds, reasons)
          : await this.commit(request, epoch, cubeIds, reasons, commitId, user);
      if (outcome !== 'model_changed') {
        return outcome;
      }
      this.options.log?.('cell_edit.model_changed', { scenarioId: request.scenarioId, attempt });
      if (attempt >= MAX_MODEL_ATTEMPTS) {
        throw modelChanged();
      }
    }
  }

  private async activeReasons(request: CellEditRequest): Promise<ReadonlyMap<string, boolean>> {
    const codes = [
      ...new Set(
        request.edits.flatMap((edit) => (edit.reasonCode === undefined ? [] : [edit.reasonCode])),
      ),
    ];
    return codes.length === 0 ? new Map() : this.reasons.activeByCode(codes);
  }

  private dryRun(
    request: CellEditRequest,
    epoch: number,
    cubeIds: readonly string[],
    reasons: ReadonlyMap<string, boolean>,
  ): Promise<CellEditResult | 'model_changed'> {
    return this.scenarios.read(request.scenarioId, (view) => {
      if (view.epoch !== epoch) {
        return 'model_changed';
      }
      const evaluation = evaluateEdits(
        request,
        documentContext(treeStateOf(view.state).model),
        cubesOf(view, cubeIds),
        reasons,
        this.options,
      );
      return {
        versions: { model: view.epoch, scenario: view.version },
        applied: evaluation.applied,
        rejected: evaluation.rejected,
      };
    });
  }

  private async commit(
    request: CellEditRequest,
    epoch: number,
    cubeIds: readonly string[],
    reasons: ReadonlyMap<string, boolean>,
    commitId: string,
    user: string | undefined,
  ): Promise<CellEditResult | 'model_changed'> {
    const source: DeltaSource = request.source ?? 'ui';
    const outcome = await this.scenarios.commit(request.scenarioId, {
      epoch,
      commitId,
      ...(user === undefined ? {} : { user }),
      plan: (state, version): Plan<Evaluation> => {
        const view: ScenarioView = { state, version, epoch };
        const evaluation = evaluateEdits(
          request,
          documentContext(treeStateOf(state).model),
          cubesOf(view, cubeIds),
          reasons,
          this.options,
        );
        if (evaluation.changes.size === 0) {
          return { result: evaluation };
        }
        const byCube = new Map<string, CellEdit[]>();
        for (const touched of evaluation.changes.values()) {
          const edits = byCube.get(touched.cubeId) ?? [];
          edits.push(touched.edit);
          byCube.set(touched.cubeId, edits);
        }
        const cubes: CubeDelta[] = [...byCube].map(([cubeId, cells]) => ({
          cubeId,
          cells,
          holds: [],
        }));
        return {
          payload: encodeDelta({
            source,
            cubes,
            audit: auditOf(evaluation),
            effects: effectsOf(treeStateOf(state), cubes),
          }),
          result: evaluation,
        };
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

export interface ReplicaHoldOptions {
  readonly maxLeafCells?: number;
  readonly log?: Log;
}

/** Applies `POST /holds` on the scenario replica: holds are ordinary versioned changes (design §3). */
export class ReplicaHoldService {
  public constructor(
    private readonly scenarios: ScenarioAccess,
    private readonly options: ReplicaHoldOptions = {},
  ) {}

  public async setHeld(request: HoldRequest, user?: string): Promise<HoldResult> {
    checkScenarioId(request.scenarioId);
    const commitId = randomUUID();
    for (let attempt = 1; ; attempt += 1) {
      const { epoch, context } = await this.scenarios.read(request.scenarioId, (view) => ({
        epoch: view.epoch,
        context: documentContext(treeStateOf(view.state).model),
      }));
      const cubeIds = validateHoldRequest(request, context);
      const outcome = await this.commit(request, epoch, cubeIds, commitId, user);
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
    request: HoldRequest,
    epoch: number,
    cubeIds: readonly string[],
    commitId: string,
    user: string | undefined,
  ): Promise<HoldResult | 'model_changed'> {
    const outcome = await this.scenarios.commit(request.scenarioId, {
      epoch,
      commitId,
      ...(user === undefined ? {} : { user }),
      plan: (state, version): Plan<HoldEvaluation> => {
        const view: ScenarioView = { state, version, epoch };
        const evaluation = evaluateHolds(
          request,
          documentContext(treeStateOf(state).model),
          cubesOf(view, cubeIds),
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
        return {
          payload: encodeDelta({ source: 'ui', cubes, audit: auditOf(evaluation), effects: [] }),
          result: evaluation,
        };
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
