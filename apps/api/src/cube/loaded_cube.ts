import type { Aggregation } from '@demandpro/domain';
import type { CubeMeasure, ScenarioCube } from './scenario_cube';
import type { CubeStructure } from './structure';

export interface LoadedCube {
  readonly cube: ScenarioCube;
  readonly structure: CubeStructure;
  /** `scenario_version` the cube is at: where it was read, then wherever catch-up moved it. */
  readonly version: number;
  /** `model_version` the structure was read at. A change forces a reload (tech spec §6.4). */
  readonly modelVersion: number;
  /** The cube's measures with ids, rules normalised to ids. */
  readonly measures: readonly CubeMeasure[];
  /** Base values per measure id (NaN for null), as passed to the cube. */
  readonly values: ReadonlyMap<string, Float64Array>;
  /** Measure codes by id, for callers that map back to the model. */
  readonly measureCodes: ReadonlyMap<string, string>;
}

/** Aggregation rules may name dimensions and the weight measure by id or by code; the cube uses ids. */
export function normalizeAggregation(
  aggregation: Aggregation,
  dimensionIdByCode: ReadonlyMap<string, string>,
  measureIdByCode: ReadonlyMap<string, string>,
): Aggregation {
  const dimension = (value: string): string => dimensionIdByCode.get(value) ?? value;
  return {
    ...aggregation,
    ...(aggregation.overrides === undefined
      ? {}
      : {
          overrides: aggregation.overrides.map((override) => ({
            ...override,
            dimensionId: dimension(override.dimensionId),
          })),
        }),
    ...(aggregation.order === undefined ? {} : { order: aggregation.order.map(dimension) }),
    ...(aggregation.weightMeasureId === undefined
      ? {}
      : {
          weightMeasureId:
            measureIdByCode.get(aggregation.weightMeasureId) ?? aggregation.weightMeasureId,
        }),
  };
}

/** The week index (the dense leaf position) of every week member id of the time dimension. */
export function weekIndexByPeriod(structure: CubeStructure): Map<string, number> {
  const weekOfPeriod = new Map<string, number>();
  const { time } = structure;
  for (const [member, id] of time.ids.entries()) {
    if (time.isLeaf[member] === 1) {
      weekOfPeriod.set(id, time.leafLo[member] as number);
    }
  }
  return weekOfPeriod;
}
