import type { APIRequestContext } from '@playwright/test';
import { expect } from './acceptance';

/** One step of a row path, as the cell and history endpoints take it. */
export interface RowStep {
  readonly attributeId: string;
  readonly valueId: string;
}

interface ModelBody {
  readonly dimensions: ReadonlyArray<{
    readonly id: string;
    readonly code: string;
    readonly kind: 'standard' | 'time';
    readonly attributes?: ReadonlyArray<{ id: string; name: string }>;
  }>;
  readonly measures: ReadonlyArray<{ id: string; name: string }>;
  readonly scenarios: ReadonlyArray<{ id: string; isDefault: boolean }>;
}

interface MainItemsBody {
  readonly ids: string[];
  readonly codes: string[];
  readonly mainItem: { attributeId: string };
  readonly attributes: ReadonlyArray<{
    id: string;
    name: string;
    values: { ids: string[]; descriptions: string[] };
  }>;
}

async function getJson<T>(api: APIRequestContext, url: string): Promise<T> {
  const response = await api.get(url);
  expect(response.ok(), `GET ${url} answered ${String(response.status())}`).toBe(true);
  return (await response.json()) as T;
}

/**
 * The ids the history and cell endpoints take, looked up by the names the worksheet shows. It
 * reads the real API, so a spec can ask the server what the grid did.
 */
export class ModelLookup {
  private constructor(
    private readonly api: APIRequestContext,
    private readonly model: ModelBody,
    private readonly timePeriods: ReadonlyMap<string, string>,
  ) {}

  public static async load(api: APIRequestContext): Promise<ModelLookup> {
    const model = await getJson<ModelBody>(api, '/api/model');
    const time = model.dimensions.find((dimension) => dimension.kind === 'time');
    if (time === undefined) {
      throw new Error('The model has no time dimension');
    }
    const members = await getJson<{ members: { ids: string[]; names: string[] } }>(
      api,
      `/api/dimensions/${time.id}/members`,
    );
    return new ModelLookup(
      api,
      model,
      new Map(members.members.names.map((name, at) => [name, members.members.ids[at] as string])),
    );
  }

  /** The id of the default scenario. */
  public get scenarioId(): string {
    const scenario = this.model.scenarios.find((candidate) => candidate.isDefault);
    if (scenario === undefined) {
      throw new Error('The model has no default scenario');
    }
    return scenario.id;
  }

  public measureId(name: string): string {
    const measure = this.model.measures.find((candidate) => candidate.name === name);
    if (measure === undefined) {
      throw new Error(`The model has no measure ${name}`);
    }
    return measure.id;
  }

  /** The id of a period by the name the grid shows (`2026`, `Q1 2026`). */
  public periodId(name: string): string {
    const id = this.timePeriods.get(name);
    if (id === undefined) {
      throw new Error(`The model has no period ${name}`);
    }
    return id;
  }

  /**
   * The path of a row: for each `[attribute, label]` the value of that attribute of that
   * dimension, found by its description (its main item by its name).
   */
  public async path(
    dimensionCode: string,
    steps: ReadonlyArray<readonly [attribute: string, label: string]>,
  ): Promise<RowStep[]> {
    const dimension = this.model.dimensions.find((candidate) => candidate.code === dimensionCode);
    if (dimension === undefined) {
      throw new Error(`The model has no dimension ${dimensionCode}`);
    }
    const items = await getJson<MainItemsBody & { names: string[] }>(
      this.api,
      `/api/dimensions/${dimension.id}/members`,
    );
    return steps.map(([attribute, label]) => {
      const found = items.attributes.find((candidate) => candidate.name === attribute);
      if (found === undefined) {
        const at = items.names.indexOf(label);
        if (at === -1) {
          throw new Error(`${dimensionCode} has no attribute or main item ${attribute} ${label}`);
        }
        return { attributeId: items.mainItem.attributeId, valueId: items.ids[at] as string };
      }
      const at = found.values.descriptions.indexOf(label);
      if (at === -1) {
        throw new Error(`${attribute} of ${dimensionCode} has no value ${label}`);
      }
      return { attributeId: found.id, valueId: found.values.ids[at] as string };
    });
  }
}
