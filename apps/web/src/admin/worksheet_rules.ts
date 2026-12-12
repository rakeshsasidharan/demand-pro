import {
  CreateWorksheetSchema,
  type CreateWorksheet,
  type Dimension,
  type MeasureDefinition,
  type Worksheet,
} from '@demandpro/domain';

export const TIME_LEVEL_NAMES = ['Year', 'Quarter', 'Month', 'Week'] as const;

export interface WorksheetDraft {
  name: string;
  /** Nesting order (D10). */
  rowDimensionIds: string[];
  slicerDimensionIds: string[];
  measureIds: string[];
  startPeriodId: string;
  endPeriodId: string;
  /** Row dimension id → levels shown by default. */
  rowDepths: Record<string, number>;
  timeDepth: number;
  hideNonDimensionedMeasures: boolean;
}

/** A period of the time dimension as the horizon pickers show it. */
export interface Period {
  id: string;
  name: string;
  levelIndex: number;
  startDate: string;
  endDate: string;
}

export interface WorksheetContext {
  dimensions: readonly Dimension[];
  measures: readonly MeasureDefinition[];
  /** Periods of the time dimension; empty until time is configured. */
  periods: readonly Period[];
}

export function emptyWorksheetDraft(): WorksheetDraft {
  return {
    name: '',
    rowDimensionIds: [],
    slicerDimensionIds: [],
    measureIds: [],
    startPeriodId: '',
    endPeriodId: '',
    rowDepths: {},
    timeDepth: 3,
    hideNonDimensionedMeasures: false,
  };
}

export function draftFromWorksheet(worksheet: Worksheet): WorksheetDraft {
  return {
    name: worksheet.name,
    rowDimensionIds: [...worksheet.rowDimensionIds],
    slicerDimensionIds: [...worksheet.slicerDimensionIds],
    measureIds: [...worksheet.measureIds],
    startPeriodId: worksheet.horizon.startPeriodId,
    endPeriodId: worksheet.horizon.endPeriodId,
    rowDepths: { ...worksheet.defaultView.rowDepths },
    timeDepth: worksheet.defaultView.timeDepth,
    hideNonDimensionedMeasures: worksheet.hideNonDimensionedMeasures,
  };
}

/** Standard (non-time) dimensions: the only ones that can be rows or slicers. */
export function planningDimensions(dimensions: readonly Dimension[]): Dimension[] {
  return dimensions.filter((dimension) => dimension.kind === 'standard');
}

export function draftToPayload(draft: WorksheetDraft): unknown {
  const rowDepths = Object.fromEntries(
    draft.rowDimensionIds.map((id) => [id, draft.rowDepths[id] ?? 1]),
  );
  return {
    name: draft.name.trim(),
    rowDimensionIds: draft.rowDimensionIds,
    slicerDimensionIds: draft.slicerDimensionIds,
    measureIds: draft.measureIds,
    horizon: { startPeriodId: draft.startPeriodId, endPeriodId: draft.endPeriodId },
    defaultView: { rowDepths, timeDepth: draft.timeDepth },
    hideNonDimensionedMeasures: draft.hideNonDimensionedMeasures,
  };
}

/** True when the measure's cube lacks `dimensionId` (D15), for the "not by …" notice. */
export function isNotDimensioned(
  measure: MeasureDefinition,
  dimensionId: string,
  cubes: ReadonlyArray<{ id: string; dimensionIds: readonly string[] }>,
): boolean {
  const cube = cubes.find((candidate) => candidate.id === measure.cubeId);
  return cube !== undefined && !cube.dimensionIds.includes(dimensionId);
}

export interface WorksheetCheck {
  problems: string[];
  payload: CreateWorksheet | undefined;
}

/** Checks a draft the way the server will, with an explanation for every problem. */
export function checkWorksheetDraft(
  draft: WorksheetDraft,
  context: WorksheetContext,
): WorksheetCheck {
  const problems: string[] = [];
  const parsed = CreateWorksheetSchema.safeParse(draftToPayload(draft));
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const where = issue.path.filter((part) => typeof part === 'string').join('.');
      problems.push(where === '' ? issue.message : `${where}: ${issue.message}`);
    }
  }
  const standard = new Map(planningDimensions(context.dimensions).map((d) => [d.id, d]));
  for (const id of [...draft.rowDimensionIds, ...draft.slicerDimensionIds]) {
    if (!standard.has(id)) {
      problems.push(
        'Rows and slicers must be non-time dimensions: time is always the column axis.',
      );
      break;
    }
  }
  for (const id of draft.slicerDimensionIds) {
    if (draft.rowDimensionIds.includes(id)) {
      problems.push('A dimension cannot be both a row dimension and a slicer.');
      break;
    }
  }
  for (const id of draft.rowDimensionIds) {
    const levels = standard.get(id)?.levels.length ?? 0;
    const depth = draft.rowDepths[id] ?? 1;
    if (depth < 1 || depth > levels) {
      problems.push(
        `The default depth of ${standard.get(id)?.name ?? id} must be between 1 and ${levels}.`,
      );
    }
  }
  if (draft.timeDepth < 1 || draft.timeDepth > TIME_LEVEL_NAMES.length) {
    problems.push(`The default time depth must be between 1 and ${TIME_LEVEL_NAMES.length}.`);
  }
  const known = new Set(context.measures.map((measure) => measure.id));
  if (draft.measureIds.some((id) => !known.has(id))) {
    problems.push('A chosen measure no longer exists.');
  }
  if (context.periods.length === 0) {
    problems.push('Time has not been configured yet. Configure it under Admin › Time first.');
  } else {
    const start = context.periods.find((period) => period.id === draft.startPeriodId);
    const end = context.periods.find((period) => period.id === draft.endPeriodId);
    if (draft.startPeriodId !== '' && start === undefined) {
      problems.push('The first period of the horizon does not exist.');
    }
    if (draft.endPeriodId !== '' && end === undefined) {
      problems.push('The last period of the horizon does not exist.');
    }
    if (start !== undefined && end !== undefined && start.startDate > end.endDate) {
      problems.push('The horizon ends before it starts.');
    }
  }
  const unique = [...new Set(problems)];
  return {
    problems: unique,
    payload: unique.length === 0 && parsed.success ? parsed.data : undefined,
  };
}
