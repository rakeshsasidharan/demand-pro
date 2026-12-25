import type { Aggregation, MeasureDefinition } from '@demandpro/domain';

/** What a cell query needs to know about the model, read once per `model_version`. */
export interface QueryMeasure {
  readonly id: string;
  readonly cubeId: string;
  readonly aggregation: Aggregation;
  readonly editable: boolean;
  readonly spreadFallback: MeasureDefinition['spreadFallback'];
  readonly validation: MeasureDefinition['validation'];
  readonly numberFormat: Pick<MeasureDefinition['numberFormat'], 'decimals'>;
  /** D21/D22: the baseline measure and reason threshold when this measure is an override. */
  readonly override: MeasureDefinition['override'];
  /** Dimension id → level ids the measure may be edited at; absent means no restriction. */
  readonly editableLevels: Readonly<Record<string, readonly string[]>> | undefined;
}

export interface QueryWorksheet {
  readonly id: string;
  readonly rowDimensionIds: readonly string[];
  readonly slicerDimensionIds: readonly string[];
  readonly measureIds: readonly string[];
}

export interface QueryContext {
  readonly modelVersion: number;
  readonly worksheets: ReadonlyMap<string, QueryWorksheet>;
  readonly measures: ReadonlyMap<string, QueryMeasure>;
  /** Level id → level index (depth + 1; the system root is level 0), across all dimensions. */
  readonly levelIndexById: ReadonlyMap<string, number>;
  readonly closedWeekIds: ReadonlySet<string>;
  readonly scenarioIds: ReadonlySet<string>;
}
