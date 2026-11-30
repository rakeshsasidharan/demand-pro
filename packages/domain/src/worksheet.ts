import { z } from 'zod';
import { IdSchema } from './primitives';

function uniqueIds(ctx: z.RefinementCtx, ids: readonly string[], field: string): void {
  const seen = new Set<string>();
  ids.forEach((id, index) => {
    if (seen.has(id)) {
      ctx.addIssue({
        code: 'custom',
        path: [field, index],
        message: `"${id}" is listed more than once`,
      });
    }
    seen.add(id);
  });
}

export const WorksheetSchema = z
  .strictObject({
    id: IdSchema,
    name: z.string().min(1, 'must not be empty'),
    /** Nesting order (D10). */
    rowDimensionIds: z.array(IdSchema).min(1, 'at least one row dimension is required'),
    slicerDimensionIds: z.array(IdSchema),
    /** May span cubes. */
    measureIds: z.array(IdSchema).min(1, 'at least one measure is required'),
    horizon: z.strictObject({ startPeriodId: IdSchema, endPeriodId: IdSchema }),
    defaultView: z.strictObject({
      rowDepths: z.record(IdSchema, z.number().int().nonnegative()),
      timeDepth: z.number().int().nonnegative(),
    }),
    /** D15. */
    hideNonDimensionedMeasures: z.boolean(),
  })
  .superRefine((worksheet, ctx) => {
    uniqueIds(ctx, worksheet.rowDimensionIds, 'rowDimensionIds');
    uniqueIds(ctx, worksheet.slicerDimensionIds, 'slicerDimensionIds');
    uniqueIds(ctx, worksheet.measureIds, 'measureIds');
    worksheet.slicerDimensionIds.forEach((id, index) => {
      if (worksheet.rowDimensionIds.includes(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['slicerDimensionIds', index],
          message: `dimension "${id}" cannot be both a row dimension and a slicer`,
        });
      }
    });
    for (const dimensionId of Object.keys(worksheet.defaultView.rowDepths)) {
      if (!worksheet.rowDimensionIds.includes(dimensionId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['defaultView', 'rowDepths', dimensionId],
          message: `dimension "${dimensionId}" is not a row dimension of this worksheet`,
        });
      }
    }
  });
export type Worksheet = z.infer<typeof WorksheetSchema>;
