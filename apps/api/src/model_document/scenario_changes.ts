import type { CopyScenario, CreateScenario, UpdateScenario } from '@demandpro/domain';
import { ModelConstraintError, NotFoundError } from '../model/errors';
import type { CopyScenarioResult, ScenarioView } from '../model/service_types';
import { allocateIds, type DocumentScenario, type ModelDocument } from './document';
import { diffFields, unchanged, type DocumentChange } from './document_change';
import type { LoadedModel } from './loaded_model';

/**
 * The admin changes to scenarios over the model document. A new scenario starts with a
 * `genesis` entry in the switch that creates it; a copy's genesis names a base written in
 * `prepare` from the source at its frozen version (design §15.4).
 */

function view(scenario: DocumentScenario): ScenarioView {
  return {
    id: scenario.id,
    code: scenario.code,
    name: scenario.name,
    isDefault: scenario.isDefault,
    status: scenario.status,
  };
}

function scenarioIndex(model: LoadedModel, id: string): number {
  const index = model.document.scenarios.findIndex((scenario) => scenario.id === id);
  if (index < 0) {
    throw new NotFoundError('Scenario', id);
  }
  return index;
}

function withScenarios(document: ModelDocument, scenarios: DocumentScenario[]): ModelDocument {
  return { ...document, scenarios };
}

/** The first scenario becomes the default, so there is always one to show (D7). */
export function createScenario(
  model: LoadedModel,
  input: CreateScenario,
): DocumentChange<ScenarioView> {
  const isDefault = model.document.scenarios.length === 0;
  const allocated = allocateIds(model.document, 'scenario', 1);
  const id = allocated.ids[0] as string;
  const scenario: DocumentScenario = {
    id,
    code: input.code,
    name: input.name,
    isDefault,
    status: 'active',
  };
  return {
    result: view(scenario),
    document: withScenarios(allocated.document, [...model.document.scenarios, scenario]),
    change: {
      entity: 'scenario',
      entityId: id,
      action: 'create',
      summary: { code: input.code, name: input.name, isDefault },
    },
    newScenario: { scenarioId: id },
  };
}

export function updateScenario(
  model: LoadedModel,
  id: string,
  input: UpdateScenario,
): DocumentChange<ScenarioView> {
  const index = scenarioIndex(model, id);
  const before = model.document.scenarios[index] as DocumentScenario;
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
    return unchanged(model, view(before));
  }
  const scenarios = model.document.scenarios.map((scenario, at) => {
    if (at === index) {
      return next;
    }
    // One default: the scenario that becomes it takes the flag from the others.
    return makeDefault && scenario.isDefault ? { ...scenario, isDefault: false } : scenario;
  });
  return {
    result: view(next),
    document: withScenarios(model.document, scenarios),
    change: { entity: 'scenario', entityId: id, action: 'update', summary: { changes } },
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
  const source = model.document.scenarios[scenarioIndex(model, sourceId)] as DocumentScenario;
  const allocated = allocateIds(model.document, 'scenario', 1);
  const id = allocated.ids[0] as string;
  const scenario: DocumentScenario = {
    id,
    code: input.code,
    name: input.name,
    isDefault: false,
    status: 'active',
  };
  const changeFor = (copiedValues: number, copiedHolds: number) =>
    ({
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
    }) as const;
  return {
    result: { scenario: view(scenario), copiedValues: 0 },
    document: withScenarios(allocated.document, [...model.document.scenarios, scenario]),
    change: changeFor(0, 0),
    newScenario: {
      scenarioId: id,
      copyFrom: sourceId,
      complete: (copied) => ({
        result: { scenario: view(scenario), copiedValues: copied.copiedValues },
        change: changeFor(copied.copiedValues, copied.copiedHolds),
      }),
    },
  };
}
