import { z } from 'zod';
import { IsoDateSchema } from './primitives';

export const TimeConfigurationTypeSchema = z.enum([
  'gregorian_iso',
  'fiscal_445',
  'fiscal_454',
  'fiscal_544',
]);
export type TimeConfigurationType = z.infer<typeof TimeConfigurationTypeSchema>;

export const TimeConfigurationSchema = z
  .strictObject({
    type: TimeConfigurationTypeSchema,
    /** Fiscal types only; weekday uses ISO numbering (1 = Monday … 7 = Sunday). */
    fiscalYearStart: z
      .strictObject({
        month: z.number().int().min(1).max(12),
        weekday: z.number().int().min(1).max(7),
      })
      .optional(),
    weekStartDay: z.union([z.literal(1), z.literal(7)]),
    horizonStartYear: z.number().int().min(1900).max(2200),
    horizonEndYear: z.number().int().min(1900).max(2200),
    /** ISO date (D13). */
    closedThrough: IsoDateSchema.optional(),
  })
  .superRefine((config, ctx) => {
    if (config.type !== 'gregorian_iso' && !config.fiscalYearStart) {
      ctx.addIssue({
        code: 'custom',
        path: ['fiscalYearStart'],
        message: 'fiscalYearStart is required for fiscal calendars',
      });
    }
    if (config.type === 'gregorian_iso' && config.fiscalYearStart) {
      ctx.addIssue({
        code: 'custom',
        path: ['fiscalYearStart'],
        message: 'fiscalYearStart is only allowed for fiscal calendars',
      });
    }
    if (config.horizonEndYear < config.horizonStartYear) {
      ctx.addIssue({
        code: 'custom',
        path: ['horizonEndYear'],
        message: 'horizonEndYear must not be before horizonStartYear',
      });
    }
  });
export type TimeConfiguration = z.infer<typeof TimeConfigurationSchema>;
