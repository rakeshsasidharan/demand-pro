import type { AggregatorRegistry } from '@demandpro/aggregation';
import { loadScenarioCube, type LoadedCube } from '../cube';
import type pg from 'pg';

interface Entry {
  readonly loaded: LoadedCube;
  readonly modelVersion: number;
}

/**
 * The scenario cubes held by this instance (tech spec §6.4). A cube is current when it was built at
 * the scenario's present `scenario_version` and the present `model_version`; otherwise it is
 * rebuilt from PostgreSQL. Cube snapshots and incremental catch-up replace the rebuild in #43.
 */
export class CubeRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly loading = new Map<string, Promise<Entry>>();

  constructor(
    private readonly pool: pg.Pool,
    private readonly registry?: AggregatorRegistry,
  ) {}

  async get(
    cubeId: string,
    scenarioId: string,
    versions: { readonly model: number; readonly scenario: number },
  ): Promise<LoadedCube> {
    const key = `${cubeId}:${scenarioId}`;
    const current = this.entries.get(key);
    if (
      current !== undefined &&
      current.modelVersion === versions.model &&
      current.loaded.cube.version === versions.scenario
    ) {
      return current.loaded;
    }
    let pending = this.loading.get(key);
    if (pending === undefined) {
      pending = loadScenarioCube(
        this.pool,
        { cubeId, scenarioId },
        this.registry === undefined ? {} : { registry: this.registry },
      )
        .then((loaded) => {
          const entry = { loaded, modelVersion: versions.model };
          this.entries.set(key, entry);
          return entry;
        })
        .finally(() => this.loading.delete(key));
      this.loading.set(key, pending);
    }
    return (await pending).loaded;
  }

  /** Forgets every cube, for example after a model change this instance did not see. */
  clear(): void {
    this.entries.clear();
  }
}
