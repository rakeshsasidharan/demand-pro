import { z } from 'zod';
import { MAX_DIMENSION_LEVELS, TIME_DIMENSION_LEVELS } from './limits';
import { AttributeValueSchema, IdSchema } from './primitives';

export const DimensionLevelSchema = z.strictObject({
  id: IdSchema,
  name: z.string().min(1, 'must not be empty'),
  depth: z.number().int().nonnegative(),
});
export type DimensionLevel = z.infer<typeof DimensionLevelSchema>;

export const DimensionKindSchema = z.enum(['standard', 'time']);
export type DimensionKind = z.infer<typeof DimensionKindSchema>;

export const DimensionSchema = z
  .strictObject({
    id: IdSchema,
    /** Stable, user-facing code. */
    code: z.string().min(1, 'must not be empty'),
    name: z.string().min(1, 'must not be empty'),
    kind: DimensionKindSchema,
    /** Ordered top → leaf. */
    levels: z.array(DimensionLevelSchema),
  })
  .superRefine((dimension, ctx) => {
    const { levels, kind } = dimension;
    if (kind === 'time') {
      if (levels.length !== TIME_DIMENSION_LEVELS) {
        ctx.addIssue({
          code: 'custom',
          path: ['levels'],
          message: `the time dimension must have exactly ${TIME_DIMENSION_LEVELS} levels`,
        });
      }
    } else if (levels.length < 1 || levels.length > MAX_DIMENSION_LEVELS) {
      ctx.addIssue({
        code: 'custom',
        path: ['levels'],
        message: `must have between 1 and ${MAX_DIMENSION_LEVELS} levels`,
      });
    }

    const ids = new Set<string>();
    levels.forEach((level, index) => {
      if (ids.has(level.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['levels', index, 'id'],
          message: `duplicate level id "${level.id}"`,
        });
      }
      ids.add(level.id);
      const previous = levels[index - 1];
      if (previous && level.depth <= previous.depth) {
        ctx.addIssue({
          code: 'custom',
          path: ['levels', index, 'depth'],
          message: 'level depths must be strictly increasing from top to leaf',
        });
      }
    });
  });
export type Dimension = z.infer<typeof DimensionSchema>;

export const MemberSchema = z.strictObject({
  id: IdSchema,
  dimensionId: IdSchema,
  code: z.string().min(1, 'must not be empty'),
  name: z.string().min(1, 'must not be empty'),
  /** Undefined only for the system root "All". */
  parentId: IdSchema.optional(),
  levelId: IdSchema,
  sortOrder: z.number().int(),
  /** Server-computed. */
  isLeaf: z.boolean(),
  attributes: z.record(z.string(), AttributeValueSchema).optional(),
});
export type Member = z.infer<typeof MemberSchema>;
