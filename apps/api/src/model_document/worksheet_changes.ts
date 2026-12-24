import {
  validationIssues,
  WorksheetSchema,
  type CreateWorksheet,
  type UpdateWorksheet,
  type Worksheet,
} from '@demandpro/domain';
import { ModelValidationError, NotFoundError } from '../model/errors';
import { allocateIds, type ModelDocument } from './document';
import { diffFields, unchanged, type DocumentChange } from './document_change';
import type { LoadedModel } from './loaded_model';

/** The deepest time level a worksheet can open at: 4 is the week (D10). */
const DEEPEST_TIME_DEPTH = 4;

function worksheetIndex(model: LoadedModel, id: string): number {
  const index = model.document.worksheets.findIndex((worksheet) => worksheet.id === id);
  if (index < 0) {
    throw new NotFoundError('Worksheet', id);
  }
  return index;
}

/** Checks a worksheet against the model: dimensions, measures, horizon and default depths. */
function checkWorksheet(model: LoadedModel, worksheet: Worksheet): void {
  const { document } = model;
  const issues: { path: string; message: string }[] = [];
  const parsed = WorksheetSchema.safeParse(worksheet);
  if (!parsed.success) {
    issues.push(...validationIssues(parsed.error));
  }

  const dimensions = new Map(document.dimensions.map((d) => [d.id, d]));
  for (const [field, ids] of [
    ['rowDimensionIds', worksheet.rowDimensionIds],
    ['slicerDimensionIds', worksheet.slicerDimensionIds],
  ] as const) {
    ids.forEach((id, index) => {
      const dimension = dimensions.get(id);
      if (dimension === undefined) {
        issues.push({ path: `${field}[${index}]`, message: `dimension "${id}" does not exist` });
      } else if (dimension.kind === 'time') {
        issues.push({
          path: `${field}[${index}]`,
          message: 'the time dimension is always the column axis (D10)',
        });
      }
    });
  }
  for (const [dimensionId, depth] of Object.entries(worksheet.defaultView.rowDepths)) {
    const dimension = dimensions.get(dimensionId);
    const listed =
      worksheet.rowDimensionIds.includes(dimensionId) ||
      worksheet.slicerDimensionIds.includes(dimensionId);
    if (dimension !== undefined && listed && depth > dimension.levels.length) {
      issues.push({
        path: `defaultView.rowDepths.${dimensionId}`,
        message: `depth ${depth} is deeper than the ${dimension.levels.length} levels of the dimension`,
      });
    }
  }
  if (worksheet.defaultView.timeDepth > DEEPEST_TIME_DEPTH) {
    issues.push({
      path: 'defaultView.timeDepth',
      message: 'depth 4 is the deepest time level (week)',
    });
  }

  const measures = new Set(document.measures.map((measure) => measure.id));
  worksheet.measureIds.forEach((id, index) => {
    if (!measures.has(id)) {
      issues.push({ path: `measureIds[${index}]`, message: `measure "${id}" does not exist` });
    }
  });

  const time = document.dimensions.find((d) => d.kind === 'time');
  const period = (id: string): { start: string; end: string } | undefined => {
    const row = time === undefined ? -1 : time.members.ids.indexOf(id);
    const start = row < 0 ? null : (time?.members.startDates?.[row] ?? null);
    const end = row < 0 ? null : (time?.members.endDates?.[row] ?? null);
    return start === null || end === null ? undefined : { start, end };
  };
  const start = period(worksheet.horizon.startPeriodId);
  const end = period(worksheet.horizon.endPeriodId);
  if (start === undefined) {
    issues.push({
      path: 'horizon.startPeriodId',
      message: `period "${worksheet.horizon.startPeriodId}" does not exist`,
    });
  }
  if (end === undefined) {
    issues.push({
      path: 'horizon.endPeriodId',
      message: `period "${worksheet.horizon.endPeriodId}" does not exist`,
    });
  }
  if (start !== undefined && end !== undefined && start.start > end.end) {
    issues.push({ path: 'horizon', message: 'the horizon ends before it starts' });
  }

  if (issues.length > 0) {
    const first = issues[0];
    throw new ModelValidationError(
      `Invalid worksheet: ${first?.path === '' ? '' : `${first?.path}: `}${first?.message}`,
      issues,
    );
  }
}

function withWorksheets(document: ModelDocument, worksheets: Worksheet[]): ModelDocument {
  return { ...document, worksheets };
}

export function createWorksheet(
  model: LoadedModel,
  input: CreateWorksheet,
): DocumentChange<Worksheet> {
  const allocated = allocateIds(model.document, 'worksheet', 1);
  const id = allocated.ids[0] as string;
  const worksheet: Worksheet = {
    id,
    name: input.name,
    rowDimensionIds: input.rowDimensionIds,
    slicerDimensionIds: input.slicerDimensionIds ?? [],
    measureIds: input.measureIds,
    horizon: input.horizon,
    defaultView: input.defaultView,
    hideNonDimensionedMeasures: input.hideNonDimensionedMeasures ?? false,
  };
  checkWorksheet(model, worksheet);
  return {
    result: worksheet,
    document: withWorksheets(allocated.document, [...model.document.worksheets, worksheet]),
    change: {
      entity: 'worksheet',
      entityId: id,
      action: 'create',
      summary: { name: worksheet.name, measures: worksheet.measureIds.length },
    },
  };
}

export function updateWorksheet(
  model: LoadedModel,
  id: string,
  input: UpdateWorksheet,
): DocumentChange<Worksheet> {
  const index = worksheetIndex(model, id);
  const before = model.document.worksheets[index] as Worksheet;
  const merged: Worksheet = {
    id,
    name: input.name ?? before.name,
    rowDimensionIds: input.rowDimensionIds ?? before.rowDimensionIds,
    slicerDimensionIds: input.slicerDimensionIds ?? before.slicerDimensionIds,
    measureIds: input.measureIds ?? before.measureIds,
    horizon: input.horizon ?? before.horizon,
    defaultView: input.defaultView ?? before.defaultView,
    hideNonDimensionedMeasures:
      input.hideNonDimensionedMeasures ?? before.hideNonDimensionedMeasures,
  };
  const changes = diffFields(
    before as unknown as Record<string, unknown>,
    merged as unknown as Record<string, unknown>,
  );
  if (Object.keys(changes).length === 0) {
    return unchanged(model, before);
  }
  checkWorksheet(model, merged);
  return {
    result: merged,
    document: withWorksheets(
      model.document,
      model.document.worksheets.map((worksheet, at) => (at === index ? merged : worksheet)),
    ),
    change: { entity: 'worksheet', entityId: id, action: 'update', summary: { changes } },
  };
}

export function deleteWorksheet(model: LoadedModel, id: string): DocumentChange<null> {
  const index = worksheetIndex(model, id);
  const worksheet = model.document.worksheets[index] as Worksheet;
  return {
    result: null,
    document: withWorksheets(
      model.document,
      model.document.worksheets.filter((_, at) => at !== index),
    ),
    change: {
      entity: 'worksheet',
      entityId: id,
      action: 'delete',
      summary: { name: worksheet.name },
    },
  };
}
