import {
  CreateAttributeWorksheetSchema,
  MAX_WORKSHEET_ROW_ATTRIBUTES,
  type AttributeDimension,
  type AttributeModelDimension,
  type AttributeWorksheet,
  type CreateAttributeWorksheet,
  type WorksheetRow,
} from '@demandpro/domain';

export const TIME_LEVEL_NAMES = ['Year', 'Quarter', 'Month', 'Week'] as const;

/** A period of the time dimension as the horizon pickers show it. */
export interface Period {
  id: string;
  name: string;
  levelIndex: number;
  startDate: string;
  endDate: string;
}

/**
 * The worksheet form on the attribute model (tech spec D28, UI spec §10.10): row attributes in
 * nesting order, one row depth, no slicers. The checks mirror the server's (§4.2, §4.3), with an
 * explanation for every problem.
 */
export interface AttributeWorksheetDraft {
  name: string;
  /** Nesting order, outermost first. */
  rows: WorksheetRow[];
  measureIds: string[];
  startPeriodId: string;
  endPeriodId: string;
  /** 0 shows only the All row; `rows.length` shows every row attribute. */
  rowDepth: number;
  timeDepth: number;
  hideNonDimensionedMeasures: boolean;
}

export interface WorksheetCube {
  readonly id: string;
  readonly name: string;
  readonly dimensionIds: readonly string[];
}

export interface WorksheetMeasure {
  readonly id: string;
  readonly name: string;
  readonly cubeId: string;
}

export interface AttributeWorksheetContext {
  readonly dimensions: readonly AttributeModelDimension[];
  readonly cubes: readonly WorksheetCube[];
  readonly measures: readonly WorksheetMeasure[];
  /** Periods of the time dimension. */
  readonly periods: readonly Period[];
}

export function emptyAttributeWorksheetDraft(): AttributeWorksheetDraft {
  return {
    name: '',
    rows: [],
    measureIds: [],
    startPeriodId: '',
    endPeriodId: '',
    rowDepth: 1,
    timeDepth: 3,
    hideNonDimensionedMeasures: false,
  };
}

export function draftFromAttributeWorksheet(
  worksheet: AttributeWorksheet,
): AttributeWorksheetDraft {
  return {
    name: worksheet.name,
    rows: worksheet.rows.map((row) => ({ ...row })),
    measureIds: [...worksheet.measureIds],
    startPeriodId: worksheet.horizon.startPeriodId,
    endPeriodId: worksheet.horizon.endPeriodId,
    rowDepth: worksheet.defaultView.rowDepth,
    timeDepth: worksheet.defaultView.timeDepth,
    hideNonDimensionedMeasures: worksheet.hideNonDimensionedMeasures,
  };
}

/** A row attribute the form can offer: a dimension's main item or one of its attributes. */
export interface RowOption {
  readonly dimensionId: string;
  readonly dimensionName: string;
  readonly attributeId: string;
  readonly name: string;
  readonly code: string;
  readonly isMainItem: boolean;
}

/** The row attributes of one dimension: the main item first, then the attributes by name. */
export interface RowOptionGroup {
  readonly dimensionId: string;
  readonly dimensionName: string;
  readonly options: readonly RowOption[];
}

const standardOf = (dimensions: readonly AttributeModelDimension[]): AttributeDimension[] =>
  dimensions.filter((dimension): dimension is AttributeDimension => dimension.kind === 'standard');

/** Every row attribute of every standard dimension, by attribute id. */
export function rowOptionsById(
  dimensions: readonly AttributeModelDimension[],
): Map<string, RowOption> {
  const options = new Map<string, RowOption>();
  for (const dimension of standardOf(dimensions)) {
    for (const option of optionsOf(dimension)) {
      options.set(option.attributeId, option);
    }
  }
  return options;
}

function optionsOf(dimension: AttributeDimension): RowOption[] {
  const base = { dimensionId: dimension.id, dimensionName: dimension.name };
  return [
    {
      ...base,
      attributeId: dimension.mainItem.attributeId,
      name: dimension.mainItem.name,
      code: dimension.code,
      isMainItem: true,
    },
    ...[...dimension.attributes]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((attribute) => ({
        ...base,
        attributeId: attribute.id,
        name: attribute.name,
        code: attribute.code,
        isMainItem: false,
      })),
  ];
}

/** The dimensions of the chosen measures' cubes, in the order the cubes name them. */
export function chosenDimensionIds(
  measureIds: readonly string[],
  context: Pick<AttributeWorksheetContext, 'cubes' | 'measures'>,
): string[] {
  const ids: string[] = [];
  for (const measureId of measureIds) {
    const measure = context.measures.find((candidate) => candidate.id === measureId);
    const cube = context.cubes.find((candidate) => candidate.id === measure?.cubeId);
    for (const dimensionId of cube?.dimensionIds ?? []) {
      if (!ids.includes(dimensionId)) {
        ids.push(dimensionId);
      }
    }
  }
  return ids;
}

/**
 * What "Add row attribute" offers (UI spec §10.10): grouped by dimension, only the dimensions of
 * the chosen measures' cubes, without the attributes already on the list.
 */
export function availableRowOptions(
  draft: Pick<AttributeWorksheetDraft, 'rows' | 'measureIds'>,
  context: AttributeWorksheetContext,
): RowOptionGroup[] {
  const used = new Set(draft.rows.map((row) => row.attributeId));
  const offered = chosenDimensionIds(draft.measureIds, context);
  return standardOf(context.dimensions)
    .filter((dimension) => offered.includes(dimension.id))
    .sort((a, b) => offered.indexOf(a.id) - offered.indexOf(b.id))
    .map((dimension) => ({
      dimensionId: dimension.id,
      dimensionName: dimension.name,
      options: optionsOf(dimension).filter((option) => !used.has(option.attributeId)),
    }))
    .filter((group) => group.options.length > 0);
}

/** The dimensions of the rows in order of first use, which picks each dimension's colour. */
export function rowDimensionOrder(rows: readonly WorksheetRow[]): string[] {
  const order: string[] = [];
  for (const row of rows) {
    if (!order.includes(row.dimensionId)) {
      order.push(row.dimensionId);
    }
  }
  return order;
}

/** Keeps the row depth within 0…rows; a fully expanded worksheet stays fully expanded. */
export function withRows(
  draft: Pick<AttributeWorksheetDraft, 'rows' | 'rowDepth'>,
  rows: WorksheetRow[],
): { rows: WorksheetRow[]; rowDepth: number } {
  const wasFull = draft.rowDepth >= draft.rows.length;
  return { rows, rowDepth: wasFull ? rows.length : Math.min(draft.rowDepth, rows.length) };
}

/** True when the measure's cube lacks `dimensionId`: its rows total over that dimension (D15). */
export function isNotByDimension(
  measure: WorksheetMeasure,
  dimensionId: string,
  cubes: readonly WorksheetCube[],
): boolean {
  const cube = cubes.find((candidate) => candidate.id === measure.cubeId);
  return cube !== undefined && !cube.dimensionIds.includes(dimensionId);
}

export function attributeDraftToPayload(draft: AttributeWorksheetDraft): unknown {
  return {
    name: draft.name.trim(),
    rows: draft.rows,
    measureIds: draft.measureIds,
    horizon: { startPeriodId: draft.startPeriodId, endPeriodId: draft.endPeriodId },
    defaultView: { rowDepth: draft.rowDepth, timeDepth: draft.timeDepth },
    hideNonDimensionedMeasures: draft.hideNonDimensionedMeasures,
  };
}

export interface AttributeWorksheetCheck {
  problems: string[];
  payload: CreateAttributeWorksheet | undefined;
}

/** Checks a draft the way the server will (tech spec §4.2), with an explanation per problem. */
export function checkAttributeWorksheetDraft(
  draft: AttributeWorksheetDraft,
  context: AttributeWorksheetContext,
): AttributeWorksheetCheck {
  const problems: string[] = [];
  const parsed = CreateAttributeWorksheetSchema.safeParse(attributeDraftToPayload(draft));
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const where = issue.path.filter((part) => typeof part === 'string').join('.');
      problems.push(where === '' ? issue.message : `${where}: ${issue.message}`);
    }
  }
  if (draft.rows.length > MAX_WORKSHEET_ROW_ATTRIBUTES) {
    problems.push(`A worksheet has at most ${MAX_WORKSHEET_ROW_ATTRIBUTES} row attributes.`);
  }
  const options = rowOptionsById(context.dimensions);
  const seen = new Set<string>();
  for (const row of draft.rows) {
    const option = options.get(row.attributeId);
    if (option === undefined || option.dimensionId !== row.dimensionId) {
      problems.push('A row attribute no longer exists. Remove it from the rows.');
    } else if (seen.has(row.attributeId)) {
      problems.push(`${option.name} is on the rows more than once.`);
    }
    seen.add(row.attributeId);
  }
  const known = new Set(context.measures.map((measure) => measure.id));
  if (draft.measureIds.some((id) => !known.has(id))) {
    problems.push('A chosen measure no longer exists.');
  }
  const chosen = chosenDimensionIds(draft.measureIds, context);
  const rowDimensions = rowDimensionOrder(draft.rows);
  for (const dimensionId of rowDimensions) {
    if (draft.measureIds.length > 0 && !chosen.includes(dimensionId)) {
      const name = options.get(
        draft.rows.find((row) => row.dimensionId === dimensionId)?.attributeId ?? '',
      )?.dimensionName;
      problems.push(
        `None of the chosen measures' cubes has ${name ?? 'the dimension of a row attribute'}. Choose a measure of a cube that has it, or remove its row attributes.`,
      );
    }
  }
  const chosenCubes = new Set(
    draft.measureIds.flatMap((id) => context.measures.find((m) => m.id === id)?.cubeId ?? []),
  );
  const coveringCube = context.cubes.some(
    (cube) =>
      chosenCubes.has(cube.id) && rowDimensions.every((id) => cube.dimensionIds.includes(id)),
  );
  if (rowDimensions.length > 1 && draft.measureIds.length > 0 && !coveringCube) {
    problems.push('At least one chosen measure must be on a cube that has every row dimension.');
  }
  if (draft.rowDepth < 0 || draft.rowDepth > draft.rows.length) {
    problems.push('The default row depth must be All or one of the row attributes.');
  }
  if (draft.timeDepth < 1 || draft.timeDepth > TIME_LEVEL_NAMES.length) {
    problems.push(`The default time depth must be between 1 and ${TIME_LEVEL_NAMES.length}.`);
  }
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
  const unique = [...new Set(problems)];
  return {
    problems: unique,
    payload: unique.length === 0 && parsed.success ? parsed.data : undefined,
  };
}
