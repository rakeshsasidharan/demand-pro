import {
  validationIssues,
  WorksheetSchema,
  type CreateWorksheet,
  type UpdateWorksheet,
  type Worksheet,
} from '@demandpro/domain';
import { ModelValidationError, NotFoundError } from './errors';
import { diffFields, type MutationOutcome, type Tx } from './transaction';

interface WorksheetRow {
  id: string;
  name: string;
  row_dimension_ids: string[];
  slicer_dimension_ids: string[];
  measure_ids: string[];
  horizon_start_period_id: string;
  horizon_end_period_id: string;
  default_view: Worksheet['defaultView'];
  hide_non_dimensioned_measures: boolean;
}

const WORKSHEET_SELECT = `
  SELECT id::text, name, row_dimension_ids::text[], slicer_dimension_ids::text[], measure_ids::text[],
         horizon_start_period_id::text, horizon_end_period_id::text, default_view,
         hide_non_dimensioned_measures
    FROM worksheet`;

function toWorksheet(row: WorksheetRow): Worksheet {
  return {
    id: row.id,
    name: row.name,
    rowDimensionIds: row.row_dimension_ids,
    slicerDimensionIds: row.slicer_dimension_ids,
    measureIds: row.measure_ids,
    horizon: { startPeriodId: row.horizon_start_period_id, endPeriodId: row.horizon_end_period_id },
    defaultView: row.default_view,
    hideNonDimensionedMeasures: row.hide_non_dimensioned_measures,
  };
}

export async function loadWorksheet(tx: Tx, id: string): Promise<Worksheet> {
  const result = await tx.query<WorksheetRow>(`${WORKSHEET_SELECT} WHERE id = $1`, [id]);
  const row = result.rows[0];
  if (row === undefined) {
    throw new NotFoundError('Worksheet', id);
  }
  return toWorksheet(row);
}

/** Checks a worksheet against the model: dimensions, measures, horizon and default depths. */
async function checkWorksheet(tx: Tx, worksheet: Worksheet): Promise<void> {
  const issues: Array<{ path: string; message: string }> = [];
  const parsed = WorksheetSchema.safeParse(worksheet);
  if (!parsed.success) {
    issues.push(...validationIssues(parsed.error));
  }

  const dimensionIds = [...worksheet.rowDimensionIds, ...worksheet.slicerDimensionIds];
  const dimensions = await tx.query<{ id: string; kind: string; levels: number }>(
    `SELECT d.id::text, d.kind,
            (SELECT count(*)::int FROM dimension_level l WHERE l.dimension_id = d.id) AS levels
       FROM dimension d WHERE d.id = ANY ($1::bigint[])`,
    [dimensionIds],
  );
  const byId = new Map(dimensions.rows.map((row) => [row.id, row]));
  for (const [field, ids] of [
    ['rowDimensionIds', worksheet.rowDimensionIds],
    ['slicerDimensionIds', worksheet.slicerDimensionIds],
  ] as const) {
    ids.forEach((id, index) => {
      const dimension = byId.get(id);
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
    const dimension = byId.get(dimensionId);
    if (dimension !== undefined && depth > dimension.levels) {
      issues.push({
        path: `defaultView.rowDepths.${dimensionId}`,
        message: `depth ${depth} is deeper than the ${dimension.levels} levels of the dimension`,
      });
    }
  }
  if (worksheet.defaultView.timeDepth > 4) {
    issues.push({
      path: 'defaultView.timeDepth',
      message: 'depth 4 is the deepest time level (week)',
    });
  }

  const measures = await tx.query<{ id: string }>(
    'SELECT id::text FROM measure WHERE id = ANY ($1::bigint[])',
    [worksheet.measureIds],
  );
  const existingMeasures = new Set(measures.rows.map((row) => row.id));
  worksheet.measureIds.forEach((id, index) => {
    if (!existingMeasures.has(id)) {
      issues.push({ path: `measureIds[${index}]`, message: `measure "${id}" does not exist` });
    }
  });

  const periods = await tx.query<{ id: string; start_date: string; end_date: string }>(
    `SELECT m.id::text, m.start_date::text, m.end_date::text
       FROM member m JOIN dimension d ON d.id = m.dimension_id AND d.kind = 'time'
      WHERE m.id = ANY ($1::bigint[])`,
    [[worksheet.horizon.startPeriodId, worksheet.horizon.endPeriodId]],
  );
  const start = periods.rows.find((row) => row.id === worksheet.horizon.startPeriodId);
  const end = periods.rows.find((row) => row.id === worksheet.horizon.endPeriodId);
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
  if (start !== undefined && end !== undefined && start.start_date > end.end_date) {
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

async function writeWorksheet(
  tx: Tx,
  id: string | undefined,
  worksheet: Worksheet,
): Promise<string> {
  const values = [
    worksheet.name,
    worksheet.rowDimensionIds,
    worksheet.slicerDimensionIds,
    worksheet.measureIds,
    worksheet.horizon.startPeriodId,
    worksheet.horizon.endPeriodId,
    JSON.stringify(worksheet.defaultView),
    worksheet.hideNonDimensionedMeasures,
  ];
  if (id === undefined) {
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO worksheet (name, row_dimension_ids, slicer_dimension_ids, measure_ids,
                              horizon_start_period_id, horizon_end_period_id, default_view,
                              hide_non_dimensioned_measures)
       VALUES ($1, $2::bigint[], $3::bigint[], $4::bigint[], $5, $6, $7::jsonb, $8) RETURNING id::text`,
      values,
    );
    return inserted.rows[0]?.id ?? '';
  }
  await tx.query(
    `UPDATE worksheet SET name = $2, row_dimension_ids = $3::bigint[], slicer_dimension_ids = $4::bigint[],
            measure_ids = $5::bigint[], horizon_start_period_id = $6, horizon_end_period_id = $7,
            default_view = $8::jsonb, hide_non_dimensioned_measures = $9
      WHERE id = $1`,
    [id, ...values],
  );
  return id;
}

export async function createWorksheet(
  tx: Tx,
  input: CreateWorksheet,
): Promise<MutationOutcome<Worksheet>> {
  const candidate: Worksheet = {
    id: '0',
    name: input.name,
    rowDimensionIds: input.rowDimensionIds,
    slicerDimensionIds: input.slicerDimensionIds ?? [],
    measureIds: input.measureIds,
    horizon: input.horizon,
    defaultView: input.defaultView,
    hideNonDimensionedMeasures: input.hideNonDimensionedMeasures ?? false,
  };
  await checkWorksheet(tx, candidate);
  const id = await writeWorksheet(tx, undefined, candidate);
  return {
    result: await loadWorksheet(tx, id),
    changes: [
      {
        entity: 'worksheet',
        entityId: id,
        action: 'create',
        summary: { name: candidate.name, measures: candidate.measureIds.length },
      },
    ],
  };
}

export async function updateWorksheet(
  tx: Tx,
  id: string,
  input: UpdateWorksheet,
): Promise<MutationOutcome<Worksheet>> {
  const before = await loadWorksheet(tx, id);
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
    return { result: before, changes: [] };
  }
  await checkWorksheet(tx, merged);
  await writeWorksheet(tx, id, merged);
  return {
    result: await loadWorksheet(tx, id),
    changes: [{ entity: 'worksheet', entityId: id, action: 'update', summary: { changes } }],
  };
}

export async function deleteWorksheet(tx: Tx, id: string): Promise<MutationOutcome<null>> {
  const worksheet = await loadWorksheet(tx, id);
  await tx.query('DELETE FROM worksheet WHERE id = $1', [id]);
  return {
    result: null,
    changes: [
      {
        entity: 'worksheet',
        entityId: id,
        action: 'delete',
        summary: { name: worksheet.name },
      },
    ],
  };
}
