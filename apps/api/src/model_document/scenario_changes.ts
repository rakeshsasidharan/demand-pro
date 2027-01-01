import {
  isBaselineScenario,
  type CopyScenario,
  type CreateScenario,
  type UpdateScenario,
} from '@demandpro/domain';
import { ModelConstraintError, NotFoundError } from '../model/errors';
import type { CopyScenarioResult, ScenarioView } from '../model/service_types';
import { allocateIds, type DocumentScenario, type ModelDocument } from './document';
import {
  diffFields,
  unchanged,
  type ChangeEntry,
  type DocumentChange,
  type NewDocumentScenario,
} from './document_change';
import type { LoadedModel } from './loaded_model';
import type { ScenarioCopy } from './scenario_copy';

/**
 * The admin changes to scenarios over the model document. A new scenario starts with a
 * `genesis` entry in the switch that creates it; a copy's genesis names a base written in
 * `prepare` from the source at its frozen version (design §15.4). The rules work on the
 * scenario list, so the attribute format (tech spec D27) shares them.
 */

export function scenarioView(scenario: DocumentScenario): ScenarioView {
  return {
    id: scenario.id,
    code: scenario.code,
    name: scenario.name,
    isDefault: scenario.isDefault,
    status: scenario.status,
  };
}

function scenarioIndex(scenarios: readonly DocumentScenario[], id: string): number {
  const index = scenarios.findIndex((scenario) => scenario.id === id);
  if (index < 0) {
    throw new NotFoundError('Scenario', id);
  }
  return index;
}

function withScenarios(document: ModelDocument, scenarios: DocumentScenario[]): ModelDocument {
  return { ...document, scenarios };
}

/** A scenario created under `id`, and its change record. The first one becomes the default (D7). */
export function newScenario(
  scenarios: readonly DocumentScenario[],
  id: string,
  input: CreateScenario,
): { scenario: DocumentScenario; change: ChangeEntry } {
  const isDefault = scenarios.length === 0;
  return {
    scenario: { id, code: input.code, name: input.name, isDefault, status: 'active' },
    change: {
      entity: 'scenario',
      entityId: id,
      action: 'create',
      summary: { code: input.code, name: input.name, isDefault },
    },
  };
}

/**
 * The scenario list after an update, or `undefined` when nothing changes. The default cannot be
 * archived, and the scenario that becomes the default takes the flag from the others.
 */
export function updatedScenarios(
  scenarios: readonly DocumentScenario[],
  id: string,
  input: UpdateScenario,
):
  | {
      before: DocumentScenario;
      next: DocumentScenario;
      scenarios: DocumentScenario[];
      change: ChangeEntry;
    }
  | { before: DocumentScenario; next: undefined } {
  const index = scenarioIndex(scenarios, id);
  const before = scenarios[index] as DocumentScenario;
  const status = input.status ?? before.status;
  const makeDefault = input.isDefault === true && !before.isDefault;

  if (status === 'archived' && (before.isDefault || makeDefault)) {
    throw new ModelConstraintError(
      before.isDefault
        ? `Scenario ${before.code} is the default scenario: make another scenario the default before archiving it`
        : 'An archived scenario cannot be the default',
      [
        {
          kind: 'default_scenario',
          id,
          code: before.code,
          count: 1,
          description: `scenario ${before.code} is the default`,
        },
      ],
    );
  }
  const next: DocumentScenario = {
    id,
    code: input.code ?? before.code,
    name: input.name ?? before.name,
    isDefault: before.isDefault || makeDefault,
    status,
  };
  const changes = diffFields(
    { code: before.code, name: before.name, isDefault: before.isDefault, status: before.status },
    { code: next.code, name: next.name, isDefault: next.isDefault, status: next.status },
  );
  if (Object.keys(changes).length === 0) {
    return { before, next: undefined };
  }
  return {
    before,
    next,
    scenarios: scenarios.map((scenario, at) => {
      if (at === index) {
        return next;
      }
      return makeDefault && scenario.isDefault ? { ...scenario, isDefault: false } : scenario;
    }),
    change: { entity: 'scenario', entityId: id, action: 'update', summary: { changes } },
  };
}

/**
 * The scenario list without `id`. The default and the baseline scenario cannot be deleted (#223):
 * `409 model_constraint`, blocking kind `default_scenario` or `baseline_scenario`. The model
 * change freezes every scenario first, so no edit lands while the scenario goes; its log and
 * blobs stay where they are, unreachable from the model, and its id is never issued again.
 */
export function deletedScenarios(
  scenarios: readonly DocumentScenario[],
  id: string,
): { scenarios: DocumentScenario[]; change: ChangeEntry } {
  const scenario = scenarios[scenarioIndex(scenarios, id)] as DocumentScenario;
  const reason = scenario.isDefault
    ? {
        kind: 'default_scenario',
        why: 'the default scenario: make another scenario the default first',
      }
    : isBaselineScenario(scenario)
      ? { kind: 'baseline_scenario', why: 'the baseline scenario' }
      : undefined;
  if (reason !== undefined) {
    throw new ModelConstraintError(
      `Scenario ${scenario.code} is ${reason.why} and cannot be deleted`,
      [
        {
          kind: reason.kind,
          id,
          code: scenario.code,
          count: 1,
          description: `scenario ${scenario.code} is ${reason.why}`,
        },
      ],
    );
  }
  return {
    scenarios: scenarios.filter((candidate) => candidate.id !== id),
    change: {
      entity: 'scenario',
      entityId: id,
      action: 'delete',
      summary: { code: scenario.code, name: scenario.name },
    },
  };
}

/**
 * A copy of `sourceId` created under `id`: never the default. Its result and change record are
 * completed once the copy knows how many values and holds it carried (D23).
 */
export function scenarioCopy(
  scenarios: readonly DocumentScenario[],
  sourceId: string,
  id: string,
  input: CopyScenario,
): {
  scenario: DocumentScenario;
  result: CopyScenarioResult;
  change: ChangeEntry;
  newScenario: NewDocumentScenario<CopyScenarioResult>;
} {
  const source = scenarios[scenarioIndex(scenarios, sourceId)] as DocumentScenario;
  const scenario: DocumentScenario = {
    id,
    code: input.code,
    name: input.name,
    isDefault: false,
    status: 'active',
  };
  const changeFor = (copiedValues: number, copiedHolds: number): ChangeEntry => ({
    entity: 'scenario',
    entityId: id,
    action: 'copy',
    summary: {
      code: input.code,
      name: input.name,
      sourceId,
      sourceCode: source.code,
      copiedValues,
      copiedHolds,
    },
  });
  return {
    scenario,
    result: { scenario: scenarioView(scenario), copiedValues: 0 },
    change: changeFor(0, 0),
    newScenario: {
      scenarioId: id,
      copyFrom: sourceId,
      complete: (copied: ScenarioCopy) => ({
        result: { scenario: scenarioView(scenario), copiedValues: copied.copiedValues },
        change: changeFor(copied.copiedValues, copied.copiedHolds),
      }),
    },
  };
}

/** The first scenario becomes the default, so there is always one to show (D7). */
export function createScenario(
  model: LoadedModel,
  input: CreateScenario,
): DocumentChange<ScenarioView> {
  const allocated = allocateIds(model.document, 'scenario', 1);
  const id = allocated.ids[0] as string;
  const { scenario, change } = newScenario(model.document.scenarios, id, input);
  return {
    result: scenarioView(scenario),
    document: withScenarios(allocated.document, [...model.document.scenarios, scenario]),
    change,
    newScenario: { scenarioId: id },
  };
}

export function updateScenario(
  model: LoadedModel,
  id: string,
  input: UpdateScenario,
): DocumentChange<ScenarioView> {
  const updated = updatedScenarios(model.document.scenarios, id, input);
  if (updated.next === undefined) {
    return unchanged(model, scenarioView(updated.before));
  }
  return {
    result: scenarioView(updated.next),
    document: withScenarios(model.document, updated.scenarios),
    change: updated.change,
  };
}

/**
 * Creates a scenario holding an exact copy of another scenario's values and holds (D23). The
 * copy is never the default.
 */
export function copyScenario(
  model: LoadedModel,
  sourceId: string,
  input: CopyScenario,
): DocumentChange<CopyScenarioResult> {
  const allocated = allocateIds(model.document, 'scenario', 1);
  const copy = scenarioCopy(model.document.scenarios, sourceId, allocated.ids[0] as string, input);
  return {
    result: copy.result,
    document: withScenarios(allocated.document, [...model.document.scenarios, copy.scenario]),
    change: copy.change,
    newScenario: copy.newScenario,
  };
}

/** Deletes a scenario that is neither the default nor the baseline (#223). */
export function deleteScenario(model: LoadedModel, id: string): DocumentChange<null> {
  const deleted = deletedScenarios(model.document.scenarios, id);
  return {
    result: null,
    document: withScenarios(model.document, deleted.scenarios),
    change: deleted.change,
  };
}
