import { z } from 'zod';
import { IdSchema } from './primitives';

export const CubeSchema = z
  .strictObject({
    id: IdSchema,
    name: z.string().min(1, 'must not be empty'),
    /** Ordered, non-time; time is implicit (D14). */
    dimensionIds: z.array(IdSchema).min(1, 'a cube needs at least one non-time dimension'),
  })
  .superRefine((cube, ctx) => {
    const seen = new Set<string>();
    cube.dimensionIds.forEach((id, index) => {
      if (seen.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['dimensionIds', index],
          message: `dimension "${id}" is listed more than once`,
        });
      }
      seen.add(id);
    });
  });
export type Cube = z.infer<typeof CubeSchema>;
